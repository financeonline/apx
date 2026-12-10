import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startImport } from '@/modules/imports';
import { drainJobs, aiCheckDeps } from '@/modules/jobs';
import { SUBMIT_TABLE_TOOL, type ModelCall, type ModelResponse, type ModelTransport } from '@/modules/ai';
import { globalRow, orgCollection } from '@/db/schema';
import { removeSeeded, seedMember, seedOrg } from '../fixtures/seed';
import { clientFor, createAuthUser, fs } from './setup';
import { auditsOf, rowOf } from './f-fixtures';

/**
 * ADR-191 end to end: an upload queues its AI cross-check; the background job sends the file to a
 * SCRIPTED model — only when the organisation's AI reading is on — and records, on the batch, every
 * figure the model read differently from APX.
 */

vi.setConfig({ testTimeout: 180_000 });

const RUN = `ac${Date.now().toString(36)}`;
const DOMAIN = `${RUN}.aicheck.itest`;
let owner: string;
let org: string;
const created: string[] = [];
const ownerDb = () => clientFor(owner, { email: `owner@${DOMAIN}` });

const BODY = [
  ',,,,',
  ',Account,Aug 2026,Jul 2026,Jun 2026',
  'Turnover,,,,',
  ',Revenue,"1,210.00","1,100.00","1,000.00"',
  'Total Turnover,,"1,210.00","1,100.00","1,000.00"',
  'Administrative Costs,,,,',
  ',Operating Expenses,300.00,"(50.00)",300.00',
  'Total Administrative Costs,,300.00,(50.00),300.00',
  ',Operating Profit,910.00,"1,150.00",700.00',
];
const csv = (title: string) => ['Profit and Loss,,,,', `${title},,,,`, 'For the period 1 June 2026 to 31 August 2026,,,,', ...BODY].join('\n');

const seen: ModelCall[] = [];
/** The model's reading: the same table, except one figure it reads wrongly. */
function scriptedReader(): ModelTransport {
  return async (call: ModelCall): Promise<ModelResponse> => {
    seen.push(call);
    const rows = [
      ['Turnover', '', '', '', ''],
      ['', 'Revenue', '1,210.00', '1,100.00', '1,000.00'],
      ['Total Turnover', '', '1,210.00', '1,100.00', '1,000.00'],
      ['Administrative Costs', '', '', '', ''],
      ['', 'Operating Expenses', '300.00', '50.00', '300.00'],
      ['Total Administrative Costs', '', '300.00', '(50.00)', '300.00'],
      ['', 'Operating Profit', '910.00', '1,150.00', '700.00'],
    ];
    return {
      content: [{ type: 'tool_use', id: 'tu-t', name: SUBMIT_TABLE_TOOL, caller: { type: 'direct' },
        input: { columns: ['', 'Account', 'Aug 2026', 'Jul 2026', 'Jun 2026'], rows, notes: [] } } as ModelResponse['content'][number]],
      stopReason: 'tool_use', usage: { inputTokens: 700, outputTokens: 300 }, model: 'scripted',
    };
  };
}

async function upload(title: string) {
  return startImport({
    organizationId: org, userId: owner, requestId: `itest-${RUN}`, db: ownerDb(),
    file: new File([csv(title)], 'Profit_and_Loss.csv', { type: 'text/csv' }),
    importType: 'pnl_report', periodStart: '2026-06-01', periodEnd: '2026-08-31', bankAccountId: null,
  });
}

/** Drains the shared queue until this organisation's check job has finished. */
async function runCheck(): Promise<void> {
  for (let round = 0; round < 15; round += 1) {
    const open = await fs().collection('jobs').where('organization_id', '==', org)
      .where('job_type', '==', 'import.ai_check').where('status', 'in', ['queued', 'running']).get();
    if (open.empty) return;
    await drainJobs(3);
  }
  throw new Error('the AI check job did not finish');
}

const checkOf = async (batchId: string) => ((await rowOf(org, 'import_batches', batchId))?.ai_check ?? {}) as Record<string, unknown>;

beforeAll(async () => {
  owner = await createAuthUser(`owner@${DOMAIN}`);
  const creator = await createAuthUser(`creator@${DOMAIN}`);
  ({ orgId: org } = await seedOrg({ name: `ITest AiCheck ${RUN}`, ownerId: creator }));
  created.push(org);
  await seedMember(org, owner, 'admin');
}, 600_000);

afterAll(async () => {
  aiCheckDeps.transport = undefined;
  const left = await fs().collection('jobs').where('organization_id', '==', org).where('status', '==', 'queued').get();
  for (const d of left.docs) await d.ref.update({ status: 'cancelled', updated_at: new Date().toISOString() });
  await removeSeeded(created, `@${DOMAIN}`);
}, 600_000);

describe('the AI cross-check of an upload', () => {
  it('is queued by the upload, and sends nothing while AI reading is off', async () => {
    aiCheckDeps.transport = scriptedReader();
    const { batchId } = await upload(`ITest Trading ${RUN} one`);
    expect((await checkOf(batchId)).status).toBe('queued');
    await runCheck();
    const check = await checkOf(batchId);
    expect(check.status).toBe('off');
    expect(seen).toHaveLength(0);
    expect(await auditsOf(org, 'document.sent_to_ai')).toHaveLength(0);
    // The check decides nothing: the batch is still waiting for its reviewer.
    expect((await rowOf(org, 'import_batches', batchId))?.status).toBe('awaiting_review');
  });

  it('sends the file, compares every figure, and names the one read differently', async () => {
    const o = (await globalRow(fs(), 'organizations', org).get()).data()!;
    await globalRow(fs(), 'organizations', org).update({ features: { ...(o.features ?? {}), ai_pdf_extraction: true } });
    aiCheckDeps.transport = scriptedReader();
    const { batchId } = await upload(`ITest Trading ${RUN} two`);
    await runCheck();
    const check = await checkOf(batchId);
    expect(check.status, String(check.reason ?? '')).toBe('done');
    // Five lines with figures, three months each.
    expect(check.compared).toBe(15);
    expect(check.matched).toBe(14);
    expect(check.difference_count).toBe(1);
    expect(check.differences).toEqual([{ label: 'Operating Expenses', column: 'Jul 2026', file: '-50', ai: '50' }]);
    expect(check.tokens_in).toBe(700);
    // The model was handed the file's own text, as data.
    const sent = JSON.stringify(seen.at(-1)!.messages[0]!.content);
    expect(sent).toContain('Operating Expenses');
    expect(sent).toContain('document_text');
    const [audit] = await auditsOf(org, 'document.sent_to_ai');
    expect((audit?.metadata as Record<string, unknown> | undefined)?.kind).toBe('cross_check');
    expect((await rowOf(org, 'import_batches', batchId))?.status).toBe('awaiting_review');
  });

  it('reads a P&L PDF APX has no reader for into rows that need a person, page by page', async () => {
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    pdf.addPage([595, 842]).drawText(`Profit and Loss ${RUN}`, { x: 60, y: 780, size: 12, font });
    const bytes = new Uint8Array(await pdf.save());
    aiCheckDeps.transport = scriptedReader();
    const result = await startImport({
      organizationId: org, userId: owner, requestId: `itest-${RUN}`, db: ownerDb(),
      file: new File([bytes], 'Profit_and_Loss.pdf', { type: 'application/pdf' }),
      importType: 'pnl_report', periodStart: '2026-06-01', periodEnd: '2026-08-31', bankAccountId: null,
    });
    expect(result.parseFailure).toMatch(/reading this file with AI/);
    await runCheck();

    const check = await checkOf(result.batchId);
    expect(`${check.mode}|${check.status}`, String(check.reason ?? '')).toBe('read|done');
    // The model was handed the PDF itself.
    const content = seen.at(-1)!.messages[0]!.content as Array<{ type: string }>;
    expect(content[0]!.type).toBe('document');
    const batch = (await rowOf(org, 'import_batches', result.batchId))!;
    expect(`${batch.status}|${batch.extraction_method}`).toBe('awaiting_review|pdf_claude');
    const rows = (await orgCollection(fs(), org, 'import_rows').where('batch_id', '==', result.batchId).get()).docs.map((d) => d.data());
    const importable = rows.filter((r) => r.status === 'valid' || r.status === 'warning');
    // Two accounts, three months; totals and profit lines are kept but never imported.
    expect(importable, JSON.stringify(rows.map((r) => [r.status, r.issues]))).toHaveLength(6);
    expect(importable.every((r) => (r.issues as Array<{ code: string }>).some((i) => i.code === 'IMP-PDF-001'))).toBe(true);
    expect(importable.every((r) => r.source_page === 1)).toBe(true);
    const audits = await auditsOf(org, 'document.sent_to_ai');
    expect(audits.some((a) => (a.metadata as Record<string, unknown> | undefined)?.kind === 'table')).toBe(true);
  });
});
