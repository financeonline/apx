import { describe, expect, it } from 'vitest';
import { Decimal } from '@/core/money';
import { buildPnlStatement, type PeriodLabel, type SnapshotRow } from '@/modules/dashboard';

/** The P&L laid out as the owner's report (ADR-194): sections down the side, months across. */

const month = (ym: string): PeriodLabel => ({
  id: `p-${ym}`, label: ym, periodStart: `${ym}-01`, periodEnd: `${ym}-28`, isComplete: true,
});

const row = (periodId: string, metricKey: string, value: string | null, over: Partial<SnapshotRow> = {}): SnapshotRow => ({
  snapshotId: `${periodId}:${metricKey}:${over.dimensionId ?? ''}`, metricKey, periodId, dimensionType: 'none',
  dimensionId: null, dimensionKey: null, value, unit: 'money', currency: 'GBP', basis: 'period_balances',
  assurance: 'verified', dataQuality: { completeness: 1, proxy: false, warnings: [], missing: [] }, components: {},
  ...over,
} as SnapshotRow);

const line = (periodId: string, key: 'income_by_account' | 'expense_by_account', accountId: string, category: string, value: string) =>
  row(periodId, key, value, { dimensionType: 'account', dimensionId: accountId, components: { category } });

const accounts = [
  { id: 'a-labour', name: 'Labour Sales', code: null, standardCategory: 'revenue' as const },
  { id: 'a-parts', name: 'Parts Sales', code: null, standardCategory: 'revenue' as const },
  { id: 'a-stock', name: 'Opening Stock', code: null, standardCategory: 'cost_of_sales' as const },
  { id: 'a-wages', name: 'Wages & Salaries', code: null, standardCategory: 'payroll' as const },
  { id: 'a-rent', name: 'Rent', code: null, standardCategory: 'operating_expense' as const },
  { id: 'a-bank', name: 'Bank charges & interest', code: null, standardCategory: 'interest_expense' as const },
];

function monthRows(p: string, f: { labour: string; parts?: string; stock: string; wages: string; rent: string; bank: string; tax: string }) {
  const d = (v: string) => new Decimal(v);
  const revenue = d(f.labour).plus(d(f.parts ?? '0')).toFixed(2);
  const opex = d(f.wages).plus(d(f.rent)).toFixed(2);
  const gross = d(revenue).minus(d(f.stock)).toFixed(2);
  const operating = d(gross).minus(d(opex)).toFixed(2);
  const net = d(operating).minus(d(f.bank)).minus(d(f.tax)).toFixed(2);
  return [
    row(p, 'revenue', revenue), row(p, 'cost_of_sales', f.stock), row(p, 'gross_profit', gross),
    row(p, 'operating_expenses', opex), row(p, 'operating_profit', operating), row(p, 'other_income', '0.00'),
    row(p, 'other_expense', '0.00'), row(p, 'interest_expense', f.bank), row(p, 'tax_expense', f.tax),
    row(p, 'net_profit', net),
    line(p, 'income_by_account', 'a-labour', 'revenue', f.labour),
    ...(f.parts === undefined ? [] : [line(p, 'income_by_account', 'a-parts', 'revenue', f.parts)]),
    line(p, 'expense_by_account', 'a-stock', 'cost_of_sales', f.stock),
    line(p, 'expense_by_account', 'a-wages', 'payroll', f.wages),
    line(p, 'expense_by_account', 'a-rent', 'operating_expense', f.rent),
    line(p, 'expense_by_account', 'a-bank', 'interest_expense', f.bank),
  ];
}

const jan = month('2026-01');
const feb = month('2026-02');
const statement = buildPnlStatement({
  months: [jan, feb],
  monthRows: [
    monthRows(jan.id, { labour: '100.00', parts: '50.00', stock: '40.00', wages: '30.00', rent: '20.00', bank: '5.00', tax: '10.00' }),
    monthRows(feb.id, { labour: '200.00', stock: '60.00', wages: '30.00', rent: '20.00', bank: '0.00', tax: '0.00' }),
  ],
  accounts,
});

const find = (key: string) => {
  const found = statement.rows.find((r) => r.key === key);
  if (!found) throw new Error(`no ${key}`);
  return found;
};

describe('the profit and loss statement', () => {
  it('puts the months across the top, newest first, as the uploaded report does', () => {
    expect(statement.columns.map((c) => c.id)).toEqual([feb.id, jan.id]);
  });

  it('lists the sections and profit lines in statement order, leaving out empty optional sections', () => {
    expect(statement.rows.map((r) => r.key)).toEqual([
      'turnover', 'cost_of_sales', 'gross_profit', 'administrative', 'operating_profit',
      'finance', 'profit_before_tax', 'taxation', 'net_profit',
    ]);
  });

  it('gives each section its own monthly total and the months added up', () => {
    const turnover = find('turnover');
    expect(turnover.amounts).toEqual(['200.00', '150.00']);
    expect(turnover.total).toBe('350.00');
    expect(find('administrative').amounts).toEqual(['50.00', '50.00']);
  });

  it('lists every line under its section, with a dash for a month nothing was posted', () => {
    const turnover = find('turnover');
    if (turnover.kind !== 'section') throw new Error('not a section');
    expect(turnover.lines.map((l) => l.name)).toEqual(['Labour Sales', 'Parts Sales']);
    const parts = turnover.lines.find((l) => l.name === 'Parts Sales')!;
    expect(parts.amounts).toEqual([null, '50.00']);
    expect(parts.total).toBe('50.00');
    const admin = find('administrative');
    if (admin.kind !== 'section') throw new Error('not a section');
    expect(admin.lines.map((l) => l.name)).toEqual(['Rent', 'Wages & Salaries']);
  });

  it('adds the tax back for profit before taxation, and takes the rest from the engine', () => {
    expect(find('net_profit').amounts).toEqual(['90.00', '45.00']);
    expect(find('profit_before_tax').amounts).toEqual(['90.00', '55.00']);
    expect(find('net_profit').total).toBe('135.00');
  });

  it('never zero-fills a total: one unknown month makes it unknown', () => {
    const s = buildPnlStatement({
      months: [jan, feb],
      monthRows: [[row(jan.id, 'revenue', '10.00')], [row(feb.id, 'revenue', null)]],
      accounts,
    });
    const turnover = s.rows.find((r) => r.key === 'turnover')!;
    expect(turnover.amounts).toEqual([null, '10.00']);
    expect(turnover.total).toBeNull();
  });
});
