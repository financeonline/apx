/**
 * Reports with one column per month (IMPORT_ENGINE.md §5 "Multi-period columns", ADR-188).
 *
 * Xero, QuickBooks and Sage all export a P&L, balance sheet or trial balance "by month" as one line
 * per account and one column per month:
 *
 *     Profit and Loss
 *     Example Ltd
 *     ,Account,Dec 2026,Nov 2026,…,Jan 2026
 *     Turnover
 *     ,Sales,"1,200.00","2,000.00",…,"900.00"
 *     Total Turnover,,"1,200.00","2,000.00",…
 *
 * Read as an ordinary table that file has no amount column and no period column, so every figure in
 * it was refused "This balance has no period" and nothing could be imported. §5 says such a report
 * FANS OUT: one row per (account, month). That is what this does, and nothing else.
 *
 * Pure: a parsed table in, a parsed table out — or `null` when the file is not laid out by month,
 * in which case the caller keeps the table exactly as parsed.
 *
 * What it keeps, so nothing is silently discarded (SOW §23):
 *   - every line above the month headings, the headings themselves, and every heading line inside
 *     the report ("Turnover", "Cost of Goods Sold") stay as `nonTabular` rows, with the reason;
 *   - every total or calculated line ("Total Turnover", "Gross Profit", "Profit after Taxation")
 *     stays as a `nonTabular` row: APX works those out from the accounts, and importing them as well
 *     would count every figure twice;
 *   - every account line becomes one row per month column it has a figure in. Each such row points
 *     at the line it came from (`sourceRef`), and names the month heading it was read under.
 *
 * Row numbers are re-issued 1…n in reading order (line, then column): a batch needs them unique,
 * and one source line now yields several rows. The source line is kept on every row ("Line").
 *
 * Each account row also keeps the SECTION it sits under ("Turnover", "Cost of Sales",
 * "Administrative Costs"; owner, 2026-12-11): the report's own statement of what the line is, which
 * the import uses to categorise an account its name alone does not settle ("Labour Sales", "Direct
 * Wages"). A section is a heading in the outermost label column; a heading indented like the
 * accounts ("Cost of Goods Sold" inside "Cost of Sales") is a sub-heading and keeps the section, and
 * an outermost total ("Total Turnover") closes it.
 */

import type { ParsedRow, ParsedTable, TargetField } from './pipeline-types';

/** The columns of a fanned-out table. Fixed, so the column map is too. */
export const MONTH_FANOUT_COLUMNS = ['Account', 'Month', 'Amount', 'Period start', 'Period end', 'Line', 'Section'] as const;

/** How the fanned-out columns map onto `period_balances` (§6.1: account + closing balance). */
export const MONTH_FANOUT_COLUMN_MAP: Readonly<Record<string, TargetField>> = {
  Account: 'account',
  Amount: 'closing_balance',
  'Period start': 'period_start',
  'Period end': 'period_end',
};

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** How far down a report the month headings may sit (titles, company name, period line, blanks). */
const HEADER_SEARCH_ROWS = 30;

/** The month a word names: "Sep", "Sept", "September", "sept." — never "Marketing". */
function monthOfWord(word: string): number | null {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (w.length < 3) return null;
  const index = MONTHS.findIndex((m) => m.startsWith(w));
  return index === -1 ? null : index + 1;
}

function fullYear(text: string): number | null {
  const n = Number(text);
  if (!Number.isInteger(n)) return null;
  if (text.length === 2) return 2000 + n;
  if (text.length === 4 && n >= 1900 && n <= 2199) return n;
  return null;
}

export interface MonthHeading { readonly start: string; readonly end: string }

function monthRange(year: number, month: number): MonthHeading {
  const mm = String(month).padStart(2, '0');
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { start: `${year}-${mm}-01`, end: `${year}-${mm}-${String(last).padStart(2, '0')}` };
}

/**
 * The calendar month a column heading names, or null when it names none.
 *
 * Read: "Dec 2026", "Sept 2026", "September 2026", "Dec-26", "Dec '26", "31 Dec 2026", "31-Dec-26",
 * "2026-12", "12/2026", and an ISO date (how the Excel reader writes a heading cell that is a date).
 * A bare month without a year is NOT a month: which year it means would be a guess.
 */
export function monthOfHeading(cell: string | null | undefined): MonthHeading | null {
  if (cell === null || cell === undefined) return null;
  const text = cell.trim();
  if (text === '') return null;

  // "Dec 2026", "Sept 2026", "Dec-26", "Dec '26", "December, 2026"
  let m = /^([A-Za-z]+\.?)[\s\-/,']+(\d{2}|\d{4})$/.exec(text);
  if (m) {
    const month = monthOfWord(m[1]!);
    const year = fullYear(m[2]!);
    return month !== null && year !== null ? monthRange(year, month) : null;
  }
  // "31 Dec 2026", "31-Dec-26" (Xero writes month ends this way in some exports)
  m = /^(\d{1,2})[\s\-/]+([A-Za-z]+\.?)[\s\-/,']+(\d{2}|\d{4})$/.exec(text);
  if (m) {
    const month = monthOfWord(m[2]!);
    const year = fullYear(m[3]!);
    return month !== null && year !== null ? monthRange(year, month) : null;
  }
  // "2026-12", "2026/12", ISO "2026-12-31" (and an Excel date read with a time)
  m = /^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2}(?:[T ][\d:.]+Z?)?)?$/.exec(text);
  if (m) {
    const month = Number(m[2]);
    return month >= 1 && month <= 12 ? monthRange(Number(m[1]), month) : null;
  }
  // "12/2026", "12-2026"
  m = /^(\d{1,2})[-/.](\d{4})$/.exec(text);
  if (m) {
    const month = Number(m[1]);
    return month >= 1 && month <= 12 ? monthRange(Number(m[2]), month) : null;
  }
  return null;
}

/** Whether a cell holds a figure: digits, separators, a sign or accounting brackets, a currency symbol. */
function isFigure(cell: string | null | undefined): boolean {
  if (cell === null || cell === undefined) return false;
  const t = cell.trim();
  return t !== '' && /\d/.test(t) && /^[(+\-−]?\s*[£$€₹]?\s*[\d.,\s]+\)?\s*-?$/.test(t);
}

/**
 * A line a report calculates rather than records: totals, profit lines, net positions. APX works
 * these out from the account lines, so importing them would count the same money twice.
 */
export function isCalculatedLine(label: string): boolean {
  const l = label.trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^total\b/.test(l)) return true;
  if (/^(gross|operating|net|trading)\s+(profit|loss|income|margin|assets|liabilities|current assets|current liabilities|surplus|deficit)\b/.test(l)) return true;
  if (/^(profit|loss|profit\s*\/\s*\(?loss\)?|profit\s*\(loss\))\s+(before|after|for|on ordinary)\b/.test(l)) return true;
  if (/^(ebitda|ebit|retained (profit|earnings) for the (year|period))\b/.test(l)) return true;
  return false;
}

interface Header {
  readonly index: number;
  /** Column index → the month it holds. */
  readonly months: ReadonlyMap<number, MonthHeading>;
  readonly firstMonthColumn: number;
}

function findHeader(rows: readonly ParsedRow[]): Header | null {
  const limit = Math.min(rows.length, HEADER_SEARCH_ROWS);
  for (let index = 0; index < limit; index += 1) {
    const cells = rows[index]!.cells;
    const months = new Map<number, MonthHeading>();
    cells.forEach((cell, c) => {
      const month = monthOfHeading(cell);
      if (month !== null) months.set(c, month);
    });
    if (months.size < 2) continue;
    // Two columns for the same month is a different report (actual against budget, say): not ours to guess.
    const distinct = new Set([...months.values()].map((m) => m.start));
    if (distinct.size !== months.size) return null;
    const firstMonthColumn = Math.min(...months.keys());
    // The account names sit to the left of the months; a report with none is not this layout.
    if (firstMonthColumn === 0) return null;
    return { index, months, firstMonthColumn };
  }
  return null;
}

/** The line's label: the last text cell to the left of the months (Xero indents accounts one column). */
function labelOf(cells: readonly (string | null)[], firstMonthColumn: number): string | null {
  const column = labelColumnOf(cells, firstMonthColumn);
  return column === null ? null : cells[column]!.trim();
}

/** The column the line's label is in, or null when it has none. */
function labelColumnOf(cells: readonly (string | null)[], firstMonthColumn: number): number | null {
  for (let c = firstMonthColumn - 1; c >= 0; c -= 1) {
    const cell = cells[c];
    if (cell !== null && cell !== undefined && cell.trim() !== '' && !isFigure(cell)) return c;
  }
  return null;
}

/**
 * Fans a month-column report out to one row per (account, month), or returns `null` when the table
 * is not laid out by month (fewer than two month headings, or no label column before them).
 */
export function fanOutMonthColumns(table: ParsedTable): ParsedTable | null {
  const header = findHeader(table.rows);
  if (header === null) return null;

  const monthColumns = [...header.months.entries()].sort(([a], [b]) => a - b);
  const headingCells = table.rows[header.index]!.cells;
  const width = MONTH_FANOUT_COLUMNS.length;
  const out: ParsedRow[] = [];
  let accountLines = 0;
  // The heading the account lines are under; see the file comment.
  let section: string | null = null;
  // Sections are headings in the outermost label column. With one label column every heading is one.
  const outermost = (cells: readonly (string | null)[]): boolean => {
    const column = labelColumnOf(cells, header.firstMonthColumn);
    return column !== null && (header.firstMonthColumn === 1 || column === 0);
  };

  const keep = (row: ParsedRow, reason: string): void => {
    out.push({
      rowNumber: out.length + 1,
      sourceRef: row.sourceRef,
      // The line as written, spread over the new columns, so the reviewer can read what it said.
      cells: fitTo(row.cells.filter((c) => c !== null && c.trim() !== ''), width),
      nonTabular: true,
      skipReason: reason,
      ...(row.hidden === true ? { hidden: true } : {}),
      ...(row.sourcePage === undefined ? {} : { sourcePage: row.sourcePage }),
    });
  };

  table.rows.forEach((row, index) => {
    if (index < header.index) {
      keep(row, 'This line is above the table (a title or the report period); it has been kept for reference but not imported.');
      return;
    }
    if (index === header.index) {
      keep(row, 'These are the column headings: one column per month.');
      return;
    }
    const label = labelOf(row.cells, header.firstMonthColumn);
    const figures = monthColumns.filter(([c]) => isFigure(row.cells[c]));
    if (figures.length === 0) {
      if (label !== null && outermost(row.cells) && !isCalculatedLine(label)) section = label;
      keep(row, 'A heading inside the report, with no figures; it has been kept for reference but not imported.');
      return;
    }
    if (label !== null && isCalculatedLine(label)) {
      if (outermost(row.cells)) section = null;
      keep(row, `"${label}" is a total the report works out from the lines above it. APX works it out too, so it is not imported — importing it would count those figures twice.`);
      return;
    }
    accountLines += 1;
    for (const [c, month] of figures) {
      out.push({
        rowNumber: out.length + 1,
        sourceRef: row.sourceRef,
        cells: [label, headingCells[c]?.trim() ?? null, row.cells[c] ?? null, month.start, month.end, String(row.rowNumber), section],
        ...(row.hidden === true ? { hidden: true } : {}),
        ...(row.sourcePage === undefined ? {} : { sourcePage: row.sourcePage }),
      });
    }
  });

  // A month heading row with no account line under it is not a month-column report we can read.
  if (accountLines === 0) return null;

  return {
    ...(table.sheet === undefined ? {} : { sheet: table.sheet }),
    columns: [...MONTH_FANOUT_COLUMNS],
    rows: out,
    ...(table.statement === undefined ? {} : { statement: table.statement }),
    warnings: table.warnings,
    ...(table.availableSheets === undefined ? {} : { availableSheets: table.availableSheets }),
    monthColumns: monthColumns.map(([, m]) => m.start).sort(),
  };
}

function fitTo(cells: readonly (string | null)[], width: number): (string | null)[] {
  const head = cells.slice(0, width - 1);
  const rest = cells.slice(width - 1);
  const fitted: (string | null)[] = [...head, rest.length === 0 ? null : rest.join(' · ')];
  while (fitted.length < width) fitted.push(null);
  return fitted.slice(0, width);
}
