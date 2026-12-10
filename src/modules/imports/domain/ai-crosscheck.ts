import { parseAmount } from './transforms/numbers';

/**
 * The AI cross-check (ADR-191): every figure APX read from a file, compared with what the model read
 * from the same file.
 *
 * Pure. Both sides go through the SAME rule, so a difference is a difference in READING, never in
 * how a number was parsed: a figure is a cell that parses as an amount, keyed by its row's label
 * (the row's first cell that is not an amount) and its column's header. A label or header that
 * repeats ("Total", the same date twice) keeps its figures in file order, compared position by
 * position.
 */

export interface TableLike {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | number | null | undefined)[])[];
}

export interface CrossCheckDifference {
  readonly label: string;
  readonly column: string;
  /** What APX read from the file; null when APX read no figure there. */
  readonly file: string | null;
  /** What the model read; null when the model read no figure there. */
  readonly ai: string | null;
}

export interface CrossCheckResult {
  /** Figures APX read. */
  readonly compared: number;
  /** Of those, the ones the model read the same. */
  readonly matched: number;
  readonly differences: readonly CrossCheckDifference[];
  /** Total differences, when `differences` was cut to its cap. */
  readonly differenceCount: number;
}

/** What is kept per batch: the first differences, enough for a reviewer to act on. */
export const CROSS_CHECK_DIFFERENCE_CAP = 50;

const norm = (s: string): string => s.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();

function cellText(cell: string | number | null | undefined): string {
  if (cell === null || cell === undefined) return '';
  return typeof cell === 'number' ? String(cell) : cell;
}

/** A cell's amount as a canonical signed decimal, or null when it is not an amount. */
export function figureOf(cell: string | number | null | undefined): string | null {
  const raw = cellText(cell).trim();
  // A date, a reference or a code with letters is not a figure, whatever digits it carries.
  if (raw === '' || /[/:]/u.test(raw) || /\d-\d/u.test(raw)) return null;
  const parsed = parseAmount(raw);
  if (!parsed.ok || parsed.empty || parsed.amount === null) return null;
  return canonical(parsed.amount);
}

function canonical(amount: string): string {
  const negative = amount.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? amount.slice(1) : amount).split('.');
  const w = whole.replace(/^0+(?=\d)/u, '');
  const f = fraction.replace(/0+$/u, '');
  const body = f === '' ? w : `${w}.${f}`;
  return negative && body !== '0' ? `-${body}` : body;
}

/** Every figure of a table, by row label and column header, in file order. */
export function figuresOf(table: TableLike): Map<string, { label: string; column: string; values: string[] }> {
  const out = new Map<string, { label: string; column: string; values: string[] }>();
  for (const row of table.rows) {
    const label = row.map(cellText).find((c) => c.trim() !== '' && figureOf(c) === null)?.trim() ?? '';
    row.forEach((cell, i) => {
      const value = figureOf(cell);
      if (value === null) return;
      const column = (table.columns[i] ?? `column ${i + 1}`).trim();
      const key = `${norm(label)}\u0000${norm(column)}`;
      const entry = out.get(key) ?? { label, column, values: [] };
      entry.values.push(value);
      out.set(key, entry);
    });
  }
  return out;
}

/** Merges the figures of several tables (the model reads a long file in parts). */
export function mergeFigures(
  parts: readonly Map<string, { label: string; column: string; values: string[] }>[],
): Map<string, { label: string; column: string; values: string[] }> {
  const out = new Map<string, { label: string; column: string; values: string[] }>();
  for (const part of parts) {
    for (const [key, entry] of part) {
      const into = out.get(key) ?? { label: entry.label, column: entry.column, values: [] };
      into.values.push(...entry.values);
      out.set(key, into);
    }
  }
  return out;
}

export function compareFigures(
  file: Map<string, { label: string; column: string; values: string[] }>,
  ai: Map<string, { label: string; column: string; values: string[] }>,
): CrossCheckResult {
  let compared = 0;
  let matched = 0;
  const differences: CrossCheckDifference[] = [];
  for (const key of new Set([...file.keys(), ...ai.keys()])) {
    const f = file.get(key);
    const a = ai.get(key);
    const label = f?.label ?? a?.label ?? '';
    const column = f?.column ?? a?.column ?? '';
    const n = Math.max(f?.values.length ?? 0, a?.values.length ?? 0);
    for (let i = 0; i < n; i += 1) {
      const fv = f?.values[i] ?? null;
      const av = a?.values[i] ?? null;
      if (fv !== null) compared += 1;
      if (fv !== null && fv === av) matched += 1;
      else differences.push({ label, column, file: fv, ai: av });
    }
  }
  return {
    compared, matched,
    differences: differences.slice(0, CROSS_CHECK_DIFFERENCE_CAP),
    differenceCount: differences.length,
  };
}
