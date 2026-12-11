import { describe, expect, it } from 'vitest';
import {
  monthsInRange, parseDateRange, previousMonths, rangeLabel, rangeVariances, rollUpSnapshots,
  type PeriodLabel, type SnapshotRow,
} from '@/modules/dashboard';

/** The from–to range on period pages (owner, 2026-12-10): months rolled up under the registry's rules. */

const month = (ym: string): PeriodLabel => {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const end = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { id: `p-${ym}`, label: ym, periodStart: `${ym}-01`, periodEnd: `${ym}-${end}`, isComplete: true };
};

const row = (periodId: string, metricKey: string, value: string | null, over: Partial<SnapshotRow> = {}): SnapshotRow => ({
  snapshotId: `${periodId}:${metricKey}`, metricKey, periodId, dimensionType: 'none', dimensionId: null, dimensionKey: null,
  value, unit: metricKey.endsWith('margin') ? 'ratio' : 'money', currency: 'GBP', basis: 'period_balances',
  assurance: 'verified', dataQuality: { completeness: 1, proxy: false, warnings: [], missing: [] }, components: {},
  ...over,
} as SnapshotRow);

const value = (rows: readonly SnapshotRow[], key: string, dim?: string): string | null => {
  const found = rows.find((r) => r.metricKey === key && (dim === undefined ? r.dimensionType === 'none' : r.dimensionKey === dim));
  if (found === undefined) throw new Error(`no ${key} row`);
  return found.value;
};

describe('the range in the URL', () => {
  it('needs two real dates, and turns a backwards range round', () => {
    expect(parseDateRange('2026-01-03', '2026-06-17')).toEqual({ from: '2026-01-03', to: '2026-06-17' });
    expect(parseDateRange('2026-06-17', '2026-01-03')).toEqual({ from: '2026-01-03', to: '2026-06-17' });
    expect(parseDateRange('2026-02-30', '2026-06-17')).toBeNull();
    expect(parseDateRange('2026-01-03', undefined)).toBeNull();
  });

  it('is named by its months when whole, by its days when not', () => {
    expect(rangeLabel({ from: '2026-01-01', to: '2026-06-30' })).toBe('Jan – Jun 2026');
    expect(rangeLabel({ from: '2026-01-03', to: '2026-06-17' })).toBe('3 Jan – 17 Jun 2026');
    expect(rangeLabel({ from: '2025-11-01', to: '2026-02-28' })).toBe('Nov 2025 – Feb 2026');
    expect(rangeLabel({ from: '2026-03-01', to: '2026-03-31' })).toBe('Mar 2026');
  });

  it('covers every month it touches, and compares with as many months just before', () => {
    const all = ['2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03'].map(month);
    const months = monthsInRange(all, { from: '2026-01-15', to: '2026-03-02' });
    expect(months.map((m) => m.id)).toEqual(['p-2026-01', 'p-2026-02', 'p-2026-03']);
    expect(previousMonths(all, months)!.map((m) => m.id)).toEqual(['p-2025-10', 'p-2025-11', 'p-2025-12']);
    // Not enough months before it: no comparison rather than a shorter one.
    expect(previousMonths(all, monthsInRange(all, { from: '2025-11-01', to: '2026-03-31' }))).toBeNull();
  });
});

describe('rolling months up', () => {
  const jan = [row('p-1', 'revenue', '1000.00'), row('p-1', 'gross_profit', '400.00'), row('p-1', 'gross_margin', '0.400000'),
    row('p-1', 'closing_cash', '5000.00'), row('p-1', 'revenue.variance.prev_period', '10.00'),
    row('p-1', 'expense_by_category', '100.00', { dimensionType: 'category', dimensionKey: 'rent' })];
  const feb = [row('p-2', 'revenue', '3000.00'), row('p-2', 'gross_profit', '600.00'), row('p-2', 'gross_margin', '0.200000'),
    row('p-2', 'closing_cash', '7500.00'),
    row('p-2', 'expense_by_category', '150.00', { dimensionType: 'category', dimensionKey: 'rent' })];

  it('adds amounts up, keeps a balance at the end, and works a margin out again from the totals', () => {
    const rolled = rollUpSnapshots([jan, feb]);
    expect(value(rolled, 'revenue')).toBe('4000.00');
    expect(value(rolled, 'gross_profit')).toBe('1000.00');
    expect(value(rolled, 'closing_cash')).toBe('7500.00');
    // 1,000 ÷ 4,000 — not the average of 40% and 20%.
    expect(value(rolled, 'gross_margin')).toBe('0.250000');
    expect(value(rolled, 'expense_by_category', 'rent')).toBe('250.00');
    // A month-on-month change is not a range's.
    expect(rolled.some((r) => r.metricKey.includes('.variance.'))).toBe(false);
  });

  it('never fills a missing month with zero', () => {
    const rolled = rollUpSnapshots([jan, feb.filter((r) => r.metricKey !== 'revenue')]);
    expect(value(rolled, 'revenue')).toBeNull();
    expect(value(rolled, 'gross_margin')).toBeNull();
    const unknown = rollUpSnapshots([jan, feb.map((r) => (r.metricKey === 'gross_profit' ? { ...r, value: null } : r))]);
    expect(value(unknown, 'gross_profit')).toBeNull();
  });

  it('keeps a margin the engine refused for a month unknown for the range', () => {
    const refused = feb.map((r) => (r.metricKey === 'gross_margin' ? { ...r, value: null } : r));
    expect(value(rollUpSnapshots([jan, refused]), 'gross_margin')).toBeNull();
  });

  it('keeps a margin for the range when one month had no sales at all', () => {
    const quiet = [row('p-3', 'revenue', '0.00'), row('p-3', 'gross_profit', '-100.00'), row('p-3', 'gross_margin', null),
      row('p-3', 'closing_cash', '7000.00')];
    // (400 + 600 − 100) ÷ (1,000 + 3,000 + 0)
    expect(value(rollUpSnapshots([jan, feb, quiet]), 'gross_margin')).toBe('0.225000');
  });

  it('compares a range with the months just before, as the engine words a change', () => {
    const now = rollUpSnapshots([jan, feb]);
    const before = rollUpSnapshots([[row('p-0', 'revenue', '2000.00')], [row('p-00', 'revenue', '2000.00')]]);
    const change = rangeVariances(now, before).find((r) => r.metricKey === 'revenue.variance.prev_period')!;
    expect(change.value).toBe('0.00');
    const up = rangeVariances(now, rollUpSnapshots([[row('p-0', 'revenue', '1000.00')], [row('p-00', 'revenue', '1000.00')]]))
      .find((r) => r.metricKey === 'revenue.variance.prev_period')!;
    expect(up.value).toBe('2000.00');
    expect(up.components.pct_change).toBe('1.000000');
  });
});
