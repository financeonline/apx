import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Decimal } from '@/core/money';
import { startImport } from '@/modules/imports';
import { orgCollection, orgRow } from '@/db/schema';
import { calculateAndAlert } from '../fixtures/adr120-orgs';
import { currentFigure } from '../fixtures/engine-reads';
import { removeSeeded, seedMember, seedOrg } from '../fixtures/seed';
import { clientFor, createAuthUser, fs, rpc } from './setup';

/**
 * ADR-188 end to end: a P&L exported BY MONTH (Xero's layout — titles, an indented account column,
 * one column per month, totals and profit lines among the accounts) uploaded through the wizard,
 * confirmed as a reviewer confirms it, committed, computed, and read back month by month.
 *
 * Before ADR-188 every account line was refused "This balance has no period" and every total
 * "This row has no account": 0 rows could be imported. Figures are made up; the shape is Xero's.
 * The accounts are the ones every organisation is seeded with, so this is about the layout.
 */

const RUN = `t${Date.now().toString(36)}`;
const DOMAIN = `${RUN}.monthcolumns.itest`;
let owner: string;
let org: string;
let batchId: string;
const created: string[] = [];
const ownerDb = () => clientFor(owner, { email: `owner@${DOMAIN}` });

const XERO_PNL_BY_MONTH = [
  'Profit and Loss,,,,',
  `ITest Trading ${RUN},,,,`,
  'For the period 1 June 2026 to 31 August 2026,,,,',
  ',,,,',
  ',Account,Aug 2026,Jul 2026,Jun 2026',
  ',,,,',
  'Turnover,,,,',
  ',Revenue,"1,210.00","1,100.00","1,000.00"',
  'Total Turnover,,"1,210.00","1,100.00","1,000.00"',
  ',,,,',
  'Cost of Sales,,,,',
  ',Cost of Sales,484.00,440.00,400.00',
  'Total Cost of Sales,,484.00,440.00,400.00',
  ',,,,',
  ',Gross Profit,726.00,660.00,600.00',
  ',,,,',
  'Administrative Costs,,,,',
  ',Operating Expenses,300.00,"(50.00)",300.00',
  'Total Administrative Costs,,300.00,(50.00),300.00',
  ',,,,',
  ',Operating Profit,426.00,710.00,300.00',
].join('\n');

beforeAll(async () => {
  owner = await createAuthUser(`owner@${DOMAIN}`);
  const creator = await createAuthUser(`creator@${DOMAIN}`);
  ({ orgId: org } = await seedOrg({ name: `ITest MonthColumns ${RUN}`, ownerId: creator }));
  created.push(org);
  await seedMember(org, owner, 'admin');

  const started = await startImport({
    organizationId: org, userId: owner, requestId: `itest-${RUN}`, db: ownerDb(),
    file: new File([XERO_PNL_BY_MONTH], 'Profit_and_Loss.csv', { type: 'text/csv' }),
    importType: 'pnl_report', periodStart: '2026-06-01', periodEnd: '2026-08-31', bankAccountId: null,
  });
  batchId = started.batchId;
}, 600_000);

afterAll(async () => {
  await removeSeeded(created, `@${DOMAIN}`);
}, 600_000);

describe('a P&L with one column per month', () => {
  it('reads one row per account and month, and nothing it cannot read', async () => {
    const rows = (await orgCollection(fs(), org, 'import_rows').where('batch_id', '==', batchId).get()).docs.map((d) => d.data());
    const byStatus = (s: string) => rows.filter((r) => r.status === s);
    expect(byStatus('error')).toHaveLength(0);
    // Three accounts × three months.
    expect(rows.filter((r) => r.status === 'valid' || r.status === 'warning')).toHaveLength(9);
    // Totals and profit lines are kept, never imported, and say why.
    const totals = byStatus('skipped').filter((r) => String((r.issues as Array<{ message: string }>)[0]?.message).includes('count those figures twice'));
    expect(totals).toHaveLength(5);
  });

  it('records the basis — each column is that month\'s own figures — instead of asking', async () => {
    const batch = (await orgRow(fs(), org, 'import_batches', batchId).get()).data()!;
    expect(batch.balance_basis).toBe('movement');
    expect(Object.keys((batch.confirmations as Record<string, unknown>) ?? {})).toContain('IMP-TB-012');
  });

  it('commits, and each month gets its own figures', async () => {
    const batch = (await orgRow(fs(), org, 'import_batches', batchId).get()).data()!;
    for (const code of (batch.required_confirmations as string[])) {
      if (code in ((batch.confirmations as Record<string, unknown>) ?? {})) continue;
      const value = code === 'IMP-RANGE-015' ? { period_start: '2026-06-01', period_end: '2026-08-31' }
        : code === 'IMP-TB-013' ? { balance_sign: 'reporting' }
        : code === 'IMP-TB-016' ? { report_complete: 'complete' }
        : { answer: 'yes' };
      const { error } = await rpc(ownerDb(), 'record_batch_confirmation', { p_batch: batchId, p_code: code, p_value: value });
      expect(error, `${code}: ${error?.message}`).toBeNull();
    }
    const { error } = await rpc(ownerDb(), 'commit_import_batch', { p_batch: batchId });
    expect(error, error?.message).toBeNull();

    const balances = (await orgCollection(fs(), org, 'period_balances').where('import_batch_id', '==', batchId).get()).docs.map((d) => d.data());
    expect(balances).toHaveLength(9);
    expect([...new Set(balances.map((b) => String(b.period_start)))].sort()).toEqual(['2026-06-01', '2026-07-01', '2026-08-01']);

    await calculateAndAlert(org);
    const value = async (ym: string, key: string) => {
      const f = await currentFigure(org, `${ym}-01`, key);
      return f?.value == null ? null : new Decimal(f.value).toFixed(2);
    };
    expect([await value('2026-06', 'revenue'), await value('2026-07', 'revenue'), await value('2026-08', 'revenue')])
      .toEqual(['1000.00', '1100.00', '1210.00']);
    // July's operating expenses were a credit of 50.00 (accounting brackets): profit is 1100 − 440 + 50.
    expect(await value('2026-07', 'net_profit')).toBe('710.00');
  }, 600_000);
});
