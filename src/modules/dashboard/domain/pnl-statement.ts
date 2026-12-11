/**
 * The profit and loss as a statement: sections down the side, months across the top (owner,
 * 2026-12-11: "show it like the Excel file" — Turnover, Cost of Sales, Administrative Costs, Finance
 * Costs and Taxation, each opening to list its lines, with the chosen months as columns). ADR-194.
 *
 * Nothing is worked out here that the engine has not already stated, with two exceptions: a line's
 * or a section's TOTAL across the months (the months added up, as a range is — `sum`, never
 * zero-filled: one unknown month makes the total unknown), and "Profit before taxation", which is
 * profit after taxation with the tax added back. Every other figure is a snapshot:
 *
 *   - a section's monthly total is its own metric (`revenue`, `cost_of_sales`, `operating_expenses`,
 *     `other_income`, `other_expense`, `interest_expense`, `tax_expense`);
 *   - a line is `income_by_account` or `expense_by_account` for that account and month;
 *   - the profit lines are `gross_profit`, `operating_profit` and `net_profit`.
 *
 * A line with no snapshot in a month had nothing posted to it that month: it shows as a dash, and
 * counts as nothing in the line's total. A section's lines may not add up to its total when some of
 * what the section holds sat on an account with no category — the page says so elsewhere.
 */

import { Decimal, parseDecimalOrNull, toMoneyString } from '@/core/money';
import type { StandardCategory } from '@/modules/financials';
import type { PeriodLabel, SnapshotRow } from './view-models';

export type StatementSectionKey =
  | 'turnover' | 'cost_of_sales' | 'administrative' | 'other_income' | 'other_costs' | 'finance' | 'taxation';

export type StatementResultKey = 'gross_profit' | 'operating_profit' | 'profit_before_tax' | 'net_profit';

interface SectionSpec {
  readonly key: StatementSectionKey;
  readonly title: string;
  /** The engine metric that states the section's monthly total. */
  readonly metric: string;
  readonly categories: readonly StandardCategory[];
  /** Shown even when nothing is in it: the statement's spine. */
  readonly always: boolean;
}

const SECTIONS: readonly SectionSpec[] = [
  { key: 'turnover', title: 'Turnover', metric: 'revenue', categories: ['revenue'], always: true },
  { key: 'cost_of_sales', title: 'Cost of sales', metric: 'cost_of_sales', categories: ['cost_of_sales'], always: true },
  {
    key: 'administrative', title: 'Administrative costs', metric: 'operating_expenses',
    categories: ['operating_expense', 'payroll', 'marketing', 'depreciation'], always: true,
  },
  { key: 'other_income', title: 'Other income', metric: 'other_income', categories: ['other_income'], always: false },
  { key: 'other_costs', title: 'Other costs', metric: 'other_expense', categories: ['other_expense'], always: false },
  { key: 'finance', title: 'Finance costs', metric: 'interest_expense', categories: ['interest_expense'], always: false },
  { key: 'taxation', title: 'Taxation', metric: 'tax_expense', categories: ['tax_expense'], always: false },
];

/** Statement order: each profit line follows the section it closes. */
const LAYOUT: ReadonlyArray<{ section: StatementSectionKey } | { result: StatementResultKey; title: string }> = [
  { section: 'turnover' },
  { section: 'cost_of_sales' },
  { result: 'gross_profit', title: 'Gross profit' },
  { section: 'administrative' },
  { result: 'operating_profit', title: 'Operating profit' },
  { section: 'other_income' },
  { section: 'other_costs' },
  { section: 'finance' },
  { result: 'profit_before_tax', title: 'Profit before taxation' },
  { section: 'taxation' },
  { result: 'net_profit', title: 'Profit after taxation' },
];

/** A month's or a total's value: a decimal string, or null when the figure is not known. */
export type StatementValue = string | null;

export interface StatementLine {
  readonly accountId: string;
  readonly name: string;
  readonly code: string | null;
  /** One per column, in the columns' order. */
  readonly amounts: readonly StatementValue[];
  readonly total: StatementValue;
}

export interface StatementSection {
  readonly kind: 'section';
  readonly key: StatementSectionKey;
  readonly title: string;
  readonly lines: readonly StatementLine[];
  readonly amounts: readonly StatementValue[];
  readonly total: StatementValue;
}

export interface StatementResult {
  readonly kind: 'result';
  readonly key: StatementResultKey;
  readonly title: string;
  readonly amounts: readonly StatementValue[];
  readonly total: StatementValue;
}

export interface PnlStatement {
  /** The months, in the order the columns are shown: newest first, as the report the owner uploads. */
  readonly columns: readonly PeriodLabel[];
  readonly rows: ReadonlyArray<StatementSection | StatementResult>;
  readonly currency: string;
}

export interface StatementAccount {
  readonly id: string;
  readonly name: string;
  readonly code: string | null;
  readonly standardCategory: StandardCategory;
}

const scalar = (rows: readonly SnapshotRow[], key: string): StatementValue | undefined => {
  const row = rows.find((r) => r.metricKey === key && r.dimensionType === 'none');
  return row === undefined ? undefined : row.value;
};

/** The months added up; unknown if any month is unknown (never zero-filled). */
function sumAll(values: readonly StatementValue[]): StatementValue {
  if (values.length === 0 || values.some((v) => v === null)) return null;
  return toMoneyString(values.reduce((acc, v) => acc.plus(new Decimal(v as string)), new Decimal(0)));
}

/** A line's months added up, where a month with nothing posted adds nothing. */
function sumPresent(values: readonly StatementValue[]): StatementValue {
  const present = values.filter((v): v is string => v !== null);
  if (present.length === 0) return null;
  return toMoneyString(present.reduce((acc, v) => acc.plus(new Decimal(v)), new Decimal(0)));
}

const isZero = (v: StatementValue): boolean => v !== null && (parseDecimalOrNull(v)?.isZero() ?? false);

/**
 * Build the statement for `months` (oldest first, as a scope carries them), from each month's
 * current snapshots (`monthRows[i]` for `months[i]`) and the chart of accounts.
 */
export function buildPnlStatement(input: {
  readonly months: readonly PeriodLabel[];
  readonly monthRows: readonly (readonly SnapshotRow[])[];
  readonly accounts: readonly StatementAccount[];
  readonly currency?: string;
}): PnlStatement {
  // Newest first: the column order of the report the owner uploads, read left to right.
  const order = input.months.map((_, i) => i).reverse();
  const columns = order.map((i) => input.months[i]!);
  const rowsFor = order.map((i) => input.monthRows[i] ?? []);
  const accounts = new Map(input.accounts.map((a) => [a.id, a]));
  const currency = input.currency
    ?? rowsFor.flat().find((r) => r.unit === 'money' && r.currency)?.currency
    ?? 'GBP';

  // Every account line the months carry, with the category the engine wrote it under.
  const lineAmounts = new Map<string, { category: StandardCategory; byColumn: Map<number, StatementValue> }>();
  rowsFor.forEach((rows, column) => {
    for (const r of rows) {
      if (r.metricKey !== 'income_by_account' && r.metricKey !== 'expense_by_account') continue;
      if (r.dimensionType !== 'account' || !r.dimensionId) continue;
      const category = (r.components.category as StandardCategory | undefined)
        ?? accounts.get(r.dimensionId)?.standardCategory;
      if (!category) continue;
      const entry = lineAmounts.get(r.dimensionId) ?? { category, byColumn: new Map() };
      entry.byColumn.set(column, r.value);
      lineAmounts.set(r.dimensionId, entry);
    }
  });

  const sections = new Map<StatementSectionKey, StatementSection>();
  for (const spec of SECTIONS) {
    const lines: StatementLine[] = [];
    for (const [accountId, entry] of lineAmounts) {
      if (!spec.categories.includes(entry.category)) continue;
      const account = accounts.get(accountId);
      const amounts = columns.map((_, c) => (entry.byColumn.has(c) ? entry.byColumn.get(c)! : null));
      lines.push({
        accountId,
        name: account?.name ?? 'An account no longer listed',
        code: account?.code ?? null,
        amounts,
        total: sumPresent(amounts),
      });
    }
    lines.sort((a, b) => (a.code ?? '').localeCompare(b.code ?? '') || a.name.localeCompare(b.name));
    const stated = rowsFor.map((rows) => scalar(rows, spec.metric));
    const amounts = stated.map((v) => (v === undefined ? null : v));
    const empty = lines.length === 0 && stated.every((v) => v === undefined || isZero(v));
    if (empty && !spec.always) continue;
    sections.set(spec.key, { kind: 'section', key: spec.key, title: spec.title, lines, amounts, total: sumAll(amounts) });
  }

  const resultAmounts = (key: StatementResultKey): StatementValue[] => rowsFor.map((rows) => {
    if (key === 'profit_before_tax') {
      const net = parseDecimalOrNull(scalar(rows, 'net_profit') ?? null);
      const tax = scalar(rows, 'tax_expense');
      const taxValue = tax === undefined ? new Decimal(0) : parseDecimalOrNull(tax);
      return net === null || taxValue === null ? null : toMoneyString(net.plus(taxValue));
    }
    return scalar(rows, key) ?? null;
  });

  const rows: Array<StatementSection | StatementResult> = [];
  for (const item of LAYOUT) {
    if ('section' in item) {
      const section = sections.get(item.section);
      if (section) rows.push(section);
      continue;
    }
    const amounts = resultAmounts(item.result);
    rows.push({ kind: 'result', key: item.result, title: item.title, amounts, total: sumAll(amounts) });
  }
  return { columns, rows, currency };
}
