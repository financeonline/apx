/**
 * A from–to range of dates on a period page (owner, 2026-12-10: "a calendar where I can choose the
 * year, month and date, from where to where, everywhere").
 *
 * The engine writes figures MONTH by month (ADR-030); a range is those months rolled up under the
 * registry's own rule for each figure (CD-09: "quarters and years are aggregates of months"), the
 * same rule `modules/marketing/domain/financials.ts` applies to financial years:
 *
 *   - `sum` (sales, costs, profit, money in and out): the months added up. NEVER ZERO-FILL
 *     (FINANCIAL_ENGINE.md §1.5): one month the engine could not state makes the total unknown.
 *   - `last` (cash, what you are owed, what you owe, the balance sheet): the position at the end of
 *     the range — the last month's figure.
 *   - `recompute`: a margin or share is worked out again from the totals it is made of; a figure
 *     that depends on "today" (runway, days to get paid or to pay) is the end month's, like a
 *     balance; the rest (concentration, month-on-month growth) have no honest range value and are
 *     unknown.
 *
 * Figures are monthly, so a range covers every month it touches: 3 January to 17 June is January
 * to June. Records (invoices, bank lines) are filtered by the exact days.
 *
 * Pure: no I/O, no clock.
 */

import { Decimal, divide, parseDecimalOrNull, toMoneyString, toRatioString } from '@/core/money';
import { weakestOf } from '@/core/assurance';
import { metricDefinition, isMetricKey, varianceKey } from '@/modules/financial-engine';
import type { PeriodLabel, SnapshotRow } from './view-models';

export interface DateRange {
  /** `YYYY-MM-DD`, inclusive. */
  readonly from: string;
  /** `YYYY-MM-DD`, inclusive. */
  readonly to: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date, or null. */
export function isoDateOrNull(value: string | null | undefined): string | null {
  if (!value || !ISO_DATE.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value ? null : value;
}

/**
 * `?from=&to=` → a range, or null when either is missing or not a date. A range entered backwards is
 * turned round rather than refused: the reader meant the days between the two.
 */
export function parseDateRange(from: string | null | undefined, to: string | null | undefined): DateRange | null {
  const a = isoDateOrNull(from);
  const b = isoDateOrNull(to);
  if (a === null || b === null) return null;
  return a <= b ? { from: a, to: b } : { from: b, to: a };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function monthEndDay(iso: string): number {
  const [y, m] = iso.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * "Jan – Jun 2026" when the range is whole months, "3 Jan – 17 Jun 2026" when it is not, with the
 * year on both ends when they differ ("Nov 2025 – Feb 2026").
 */
export function rangeLabel(range: DateRange): string {
  const [fy, fm, fd] = range.from.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = range.to.split('-').map(Number) as [number, number, number];
  const whole = fd === 1 && td === monthEndDay(range.to);
  const part = (d: number, m: number) => (whole ? MONTHS[m - 1]! : `${d} ${MONTHS[m - 1]!}`);
  if (fy === ty && fm === tm) return whole ? `${MONTHS[fm - 1]} ${fy}` : `${fd} – ${td} ${MONTHS[fm - 1]} ${fy}`;
  return fy === ty ? `${part(fd, fm)} – ${part(td, tm)} ${ty}` : `${part(fd, fm)} ${fy} – ${part(td, tm)} ${ty}`;
}

/** The months a range touches, oldest first, of those given (newest first or in any order). */
export function monthsInRange(periods: readonly PeriodLabel[], range: DateRange): PeriodLabel[] {
  return periods
    .filter((p) => p.periodEnd >= range.from && p.periodStart <= range.to)
    .sort((a, b) => a.periodStart.localeCompare(b.periodStart));
}

/**
 * The months just before a range, as many as it has, oldest first — what its change column compares
 * with. Null unless every one of them has figures: a comparison over fewer months is not like for like.
 */
export function previousMonths(periods: readonly PeriodLabel[], months: readonly PeriodLabel[]): PeriodLabel[] | null {
  if (months.length === 0) return null;
  const earlier = [...periods]
    .filter((p) => p.periodStart < months[0]!.periodStart)
    .sort((a, b) => b.periodStart.localeCompare(a.periodStart))
    .slice(0, months.length)
    .reverse();
  if (earlier.length < months.length) return null;
  // Consecutive: the month before the range and back, with no gap.
  for (let i = 1; i < earlier.length; i += 1) {
    if (nextMonthStart(earlier[i - 1]!.periodStart) !== earlier[i]!.periodStart) return null;
  }
  if (nextMonthStart(earlier[earlier.length - 1]!.periodStart) !== months[0]!.periodStart) return null;
  return earlier;
}

function nextMonthStart(iso: string): string {
  const [y, m] = iso.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

/** The label for a run of months: "Jan – Jun 2026". */
export function monthsLabel(months: readonly PeriodLabel[]): string {
  if (months.length === 0) return '';
  return rangeLabel({ from: months[0]!.periodStart, to: months[months.length - 1]!.periodEnd });
}

// ---------------------------------------------------------------------------------------------
// Rolling months up
// ---------------------------------------------------------------------------------------------

/** Ratios rebuilt from totals: numerator ÷ denominator, both `sum` figures (the registry's dependencies). */
const RATIO_OF: Readonly<Record<string, readonly [string, string]>> = {
  gross_margin: ['gross_profit', 'revenue'],
  operating_margin: ['operating_profit', 'revenue'],
  net_margin: ['net_profit', 'revenue'],
  contribution_margin_ratio: ['contribution_margin', 'revenue'],
  customer_revenue_share: ['customer_revenue', 'revenue'],
};

type RollRule = 'sum' | 'last' | 'ratio' | 'unknown';

function ruleFor(metricKey: string): RollRule {
  if (!isMetricKey(metricKey)) return 'unknown';
  const def = metricDefinition(metricKey);
  if (def.aggregation === 'sum') return 'sum';
  if (def.aggregation === 'last') return 'last';
  if (RATIO_OF[metricKey]) return 'ratio';
  return def.asOfDependent ? 'last' : 'unknown';
}

/** A row's identity across months: the figure and, for a breakdown, which line of it. */
function cellKey(row: SnapshotRow): string {
  return [row.metricKey, row.dimensionType, row.dimensionId ?? '', row.dimensionKey ?? ''].join('\u0000');
}

function mergedQuality(rows: readonly SnapshotRow[]): SnapshotRow['dataQuality'] {
  const warnings = new Set<string>();
  const missing = new Set<string>();
  let completeness = 1;
  let proxy = false;
  for (const r of rows) {
    r.dataQuality.warnings.forEach((w) => warnings.add(w));
    r.dataQuality.missing.forEach((m) => missing.add(m));
    completeness = Math.min(completeness, r.dataQuality.completeness);
    proxy ||= r.dataQuality.proxy;
  }
  return {
    completeness, proxy,
    warnings: [...warnings] as SnapshotRow['dataQuality']['warnings'],
    missing: [...missing] as SnapshotRow['dataQuality']['missing'],
  };
}

function weakest(rows: readonly SnapshotRow[]): SnapshotRow['assurance'] {
  return rows.slice(1).reduce((a, r) => weakestOf(a, r.assurance), rows[0]!.assurance);
}

/**
 * The months' snapshots rolled up into one set, as if the range were one period. `byMonth` holds
 * each month's rows, oldest first; the result carries the LAST month's period id, so a balance and
 * a link to the end month still resolve.
 *
 * Variance rows (`*.variance.*`) are dropped: they compare one month with another, never a range.
 * `rangeVariances` makes the range's own.
 */
export function rollUpSnapshots(byMonth: readonly (readonly SnapshotRow[])[]): SnapshotRow[] {
  if (byMonth.length === 0) return [];
  const cells = new Map<string, (SnapshotRow | undefined)[]>();
  byMonth.forEach((rows, i) => {
    for (const row of rows) {
      if (row.metricKey.includes('.variance.')) continue;
      const key = cellKey(row);
      const slot = cells.get(key) ?? new Array<SnapshotRow | undefined>(byMonth.length).fill(undefined);
      slot[i] = row;
      cells.set(key, slot);
    }
  });

  const out: SnapshotRow[] = [];
  const totals = new Map<string, Decimal | null>(); // scalar `sum` totals, for the ratios
  const ratioCells: (SnapshotRow | undefined)[][] = [];

  for (const slot of cells.values()) {
    const present = slot.filter((r): r is SnapshotRow => r !== undefined);
    const last = slot[slot.length - 1];
    const rule = ruleFor(present[0]!.metricKey);
    if (rule === 'last') {
      if (last) out.push(last);
      continue;
    }
    if (rule === 'ratio') { ratioCells.push(slot); continue; }
    const template = last ?? present[present.length - 1]!;
    let value: string | null = null;
    if (rule === 'sum' && present.length === slot.length) {
      const parts = present.map((r) => parseDecimalOrNull(r.value));
      if (parts.every((p) => p !== null)) {
        const total = (parts as Decimal[]).reduce((a, b) => a.plus(b), new Decimal(0));
        value = toMoneyString(total);
        if (template.dimensionType === 'none') totals.set(template.metricKey, total);
      }
    }
    if (rule === 'sum' && value === null && template.dimensionType === 'none') totals.set(template.metricKey, null);
    out.push({
      ...template,
      snapshotId: `range:${cellKey(template)}`,
      periodId: template.periodId,
      value,
      assurance: weakest(present),
      dataQuality: mergedQuality(present),
      components: { months: byMonth.length },
    });
  }

  // Customer share needs each customer's own total; margins need the scalar totals.
  const customerTotals = new Map<string, Decimal | null>();
  for (const row of out) {
    if (row.metricKey === 'customer_revenue') customerTotals.set(`${row.dimensionType}\u0000${row.dimensionId ?? ''}`, parseDecimalOrNull(row.value));
  }
  for (const slot of ratioCells) {
    const present = slot.filter((r): r is SnapshotRow => r !== undefined);
    const template = slot[slot.length - 1] ?? present[present.length - 1]!;
    const [numKey, denKey] = RATIO_OF[template.metricKey]!;
    // A month whose own ratio the engine refused (no cost of sales, negative revenue — ADR-106,
    // §3.1) makes the range's unknown too: the totals would hide what the months said. A month with
    // no sales at all is not that: it has no margin of its own (nothing to divide by), but it takes
    // nothing away from the range's — a year with an empty December still has a margin.
    const monthDenominator = (i: number): Decimal | null => {
      const row = byMonth[i]?.find((r) => r.metricKey === denKey && r.dimensionType === 'none');
      return row ? parseDecimalOrNull(row.value) : null;
    };
    const refused = present.length < slot.length || slot.some((r, i) => r !== undefined && r.value === null
      && !(template.dimensionType === 'none' && monthDenominator(i)?.isZero() === true));
    const numerator = template.dimensionType === 'none'
      ? totals.get(numKey) ?? null
      : customerTotals.get(`${template.dimensionType}\u0000${template.dimensionId ?? ''}`) ?? null;
    const denominator = totals.get(denKey) ?? null;
    let value: string | null = null;
    if (!refused && numerator !== null && denominator !== null && denominator.greaterThan(0)) {
      const ratio = divide(numerator, denominator);
      value = ratio === null ? null : toRatioString(ratio);
    }
    const quality = mergedQuality(present);
    out.push({
      ...template,
      snapshotId: `range:${cellKey(template)}`,
      value,
      assurance: weakest(present),
      // A worked-out margin carries no month's reason for having none.
      dataQuality: value === null ? quality : { ...quality, missing: [] },
      components: { months: byMonth.length },
    });
  }
  return out;
}

/**
 * The range's change column: each figure against the same figure over the months just before
 * (`prev_period`), as variance rows shaped like the engine's (value = the difference, components
 * `pct_change` as a fraction, refused across zero or a change of sign — §3.2).
 */
export function rangeVariances(current: readonly SnapshotRow[], previous: readonly SnapshotRow[]): SnapshotRow[] {
  const before = new Map(previous.map((r) => [cellKey(r), r]));
  const out: SnapshotRow[] = [];
  for (const row of current) {
    if (row.dimensionType !== 'none') continue;
    const prior = before.get(cellKey(row));
    const now = parseDecimalOrNull(row.value);
    const then = prior ? parseDecimalOrNull(prior.value) : null;
    if (!prior || now === null || then === null) continue;
    const diff = now.minus(then);
    const signChange = !then.isZero() && !now.isZero() && then.isNegative() !== now.isNegative();
    const pct = then.isZero() || signChange ? null : divide(diff, then.abs());
    const basisDiffers = prior.basis !== row.basis;
    out.push({
      ...row,
      snapshotId: `range:${varianceKey(row.metricKey, 'prev_period')}`,
      metricKey: varianceKey(row.metricKey, 'prev_period'),
      value: row.unit === 'money' ? toMoneyString(diff) : toRatioString(diff),
      dataQuality: basisDiffers
        ? { ...row.dataQuality, warnings: [...row.dataQuality.warnings, 'basis_differs'] as SnapshotRow['dataQuality']['warnings'] }
        : row.dataQuality,
      components: { pct_change: pct === null ? null : toRatioString(pct) },
    });
  }
  return out;
}
