/**
 * Reports with one column per month (IMPORT_ENGINE.md §5 "Multi-period columns", ADR-188).
 *
 * The reported failure: a Xero "Profit and Loss" exported by month (accounts down the side, Jan–Dec
 * across the top) was refused line by line — "This balance has no period" on every account, "This
 * row has no account" on every total — so 0 rows could be imported. The figures below are made up;
 * the SHAPE is Xero's, cell for cell: title lines, an indented account column, "Sept", thousands
 * separators, accounting brackets, totals in the first column and profit lines in the second.
 */

import { describe, expect, it } from 'vitest';
import * as exceljsNamespace from 'exceljs';
import { parseCsv } from '../../src/modules/imports/domain/parsers/csv';
import { parseXlsx } from '../../src/modules/imports/domain/parsers/xlsx';
import { isKnownHeader } from '../../src/modules/imports/domain/mapping/synonyms';
import { runPipeline } from '../../src/modules/imports/domain/pipeline';
import {
  fanOutMonthColumns, isCalculatedLine, monthOfHeading, MONTH_FANOUT_COLUMN_MAP,
} from '../../src/modules/imports/domain/month-columns';
import { storedNameKey } from '../../src/modules/imports/domain/mapping/counterparty';
import { categoryForReportLine } from '../../src/modules/imports/domain/mapping/category-keywords';
import type { ParsedTable } from '../../src/modules/imports/domain/pipeline-types';

const ExcelJS =
  (exceljsNamespace as unknown as { default?: typeof exceljsNamespace }).default ?? exceljsNamespace;

const XERO_PNL = [
  'Profit and Loss,,,,',
  'Example Trading Ltd,,,,',
  'For the period 1 September 2026 to 30 November 2026,,,,',
  ',,,,',
  ',Account,Nov 2026,Oct 2026,Sept 2026',
  ',,,,',
  'Turnover,,,,',
  ',Service Income,"1,200.50","2,000.00",900.00',
  ',Rental Income,0.00,"(1,049.01)",300.00',
  'Total Turnover,,"1,200.50",950.99,"1,200.00"',
  ',,,,',
  'Administrative Costs,,,,',
  ',Rent,500.00,500.00,500.00',
  ',Wages & Salaries,"(3,000.00)",250.00,250.00',
  'Total Administrative Costs,,"(2,500.00)",750.00,750.00',
  ',,,,',
  ',Gross Profit,"3,700.50",200.99,450.00',
  ',Profit after Taxation,"3,700.50",200.99,450.00',
  'Taxation,,,,',
  ',Taxation,0.00,0.00,10.00',
].join('\n');

function csvTable(text: string): ParsedTable {
  return parseCsv(text, { delimiter: ',', isHeaderCell: isKnownHeader });
}

function pipeline(table: ParsedTable, columnMap = MONTH_FANOUT_COLUMN_MAP) {
  return runPipeline({
    organizationId: 'org', importType: 'pnl_report', targetTable: 'period_balances', table, columnMap,
    transforms: {}, baseCurrency: 'GBP', today: '2026-12-10',
    declaredPeriodStart: '2026-09-01', declaredPeriodEnd: '2026-11-30',
    accounts: [
      { id: 'a-lab', code: null, normalizedName: storedNameKey('service income') },
      { id: 'a-car', code: null, normalizedName: storedNameKey('rental income') },
      { id: 'a-rent', code: null, normalizedName: storedNameKey('rent') },
      { id: 'a-wag', code: null, normalizedName: storedNameKey('wages & salaries') },
      { id: 'a-tax', code: null, normalizedName: storedNameKey('taxation') },
    ],
    counterparties: [], existingRecords: [],
  });
}

describe('monthOfHeading', () => {
  it.each([
    ['Dec 2026', '2026-12-01', '2026-12-31'],
    ['Sept 2026', '2026-09-01', '2026-09-30'],
    ['September 2026', '2026-09-01', '2026-09-30'],
    ['Feb-28', '2028-02-01', '2028-02-29'],
    ["Mar '26", '2026-03-01', '2026-03-31'],
    ['31 Dec 2026', '2026-12-01', '2026-12-31'],
    ['30-Jun-26', '2026-06-01', '2026-06-30'],
    ['2026-07', '2026-07-01', '2026-07-31'],
    ['2026-07-31', '2026-07-01', '2026-07-31'],
    ['07/2026', '2026-07-01', '2026-07-31'],
  ])('reads %s as a month', (cell, start, end) => {
    expect(monthOfHeading(cell)).toEqual({ start, end });
  });

  it.each(['Account', 'Dec', 'Marketing 2026', 'Total', '2026', '13/2026', 'YTD 2026', '', null])(
    'does not read %s as a month', (cell) => {
      expect(monthOfHeading(cell)).toBeNull();
    },
  );
});

describe('isCalculatedLine', () => {
  it.each(['Total Turnover', 'Total Cost of Sales', 'Gross Profit', 'Operating Profit', 'Net Profit', 'Net Assets',
    'Profit on Ordinary Activities Before Taxation', 'Profit after Taxation', 'Profit/(Loss) for the year', 'EBITDA'])(
    '%s is calculated, not imported', (label) => expect(isCalculatedLine(label)).toBe(true),
  );
  it.each(['Service Income', 'Taxation', 'Interest Income', 'Loss on disposal of assets', 'Profit share paid', 'Totally Wired Ltd'])(
    '%s is an account', (label) => expect(isCalculatedLine(label)).toBe(false),
  );
});

describe('fanOutMonthColumns: a Xero P&L by month', () => {
  const table = fanOutMonthColumns(csvTable(XERO_PNL))!;

  it('recognises the layout', () => {
    expect(table).not.toBeNull();
    expect(table.monthColumns).toEqual(['2026-09-01', '2026-10-01', '2026-11-01']);
  });

  it('accounts for every source line: one row per account and month, every other line kept', () => {
    const accountRows = table.rows.filter((r) => r.nonTabular !== true);
    // Five accounts × three months, each pointing at the line it came from.
    expect(accountRows).toHaveLength(15);
    const sourceLines = new Set(table.rows.map((r) => r.sourceRef));
    // Every non-blank line of the file is represented (blank lines produce no record at all).
    expect(sourceLines.size).toBe(csvTable(XERO_PNL).rows.length);
    // Row numbers are unique, 1…n.
    expect(table.rows.map((r) => r.rowNumber)).toEqual(table.rows.map((_, i) => i + 1));
  });

  it('never imports a total or profit line, and says why', () => {
    const imported = table.rows.filter((r) => r.nonTabular !== true).map((r) => r.cells[0]);
    for (const label of ['Total Turnover', 'Total Administrative Costs', 'Gross Profit', 'Profit after Taxation']) {
      expect(imported).not.toContain(label);
      const kept = table.rows.find((r) => r.nonTabular === true && r.skipReason?.includes(`"${label}"`));
      expect(kept?.skipReason).toMatch(/count those figures twice/);
    }
    // A heading and an account can share a name: only the line with figures is the account.
    expect(imported.filter((l) => l === 'Taxation')).toHaveLength(3);
  });
});

describe('the pipeline over a fanned-out report', () => {
  const result = pipeline(fanOutMonthColumns(csvTable(XERO_PNL))!);
  const rowsOf = (account: string) => result.rows.filter((r) => r.mapped.account === account);

  it('imports every figure with its own month — no "has no period", no "has no account"', () => {
    expect(result.counts.error ?? 0).toBe(0);
    expect(result.rows.flatMap((r) => r.issues.map((i) => i.code))).not.toContain('IMP-PERIOD-005');
    expect(result.counts.valid).toBe(15);
    expect(rowsOf('Service Income').map((r) => [r.mapped.period_start, r.mapped.period_end, r.mapped.closing_balance])).toEqual([
      ['2026-11-01', '2026-11-30', '1200.50'],
      ['2026-10-01', '2026-10-31', '2000.00'],
      ['2026-09-01', '2026-09-30', '900.00'],
    ]);
  });

  it('reads accounting brackets as negatives and keeps zero months as zero', () => {
    expect(rowsOf('Rental Income').map((r) => r.mapped.closing_balance)).toEqual(['0.00', '-1049.01', '300.00']);
    expect(rowsOf('Wages & Salaries')[0]!.mapped.closing_balance).toBe('-3000.00');
  });

  it('does not warn that a report spanning months spans months', () => {
    expect(result.batchIssues.map((i) => i.code)).not.toContain('IMP-PER-012');
  });

  it('still asks the sign and completeness questions', () => {
    expect(result.requiredConfirmations).toEqual(expect.arrayContaining(['IMP-TB-013', 'IMP-TB-016']));
  });
});

describe('the same report as an Excel workbook', () => {
  it('fans out with real date headings and numeric cells', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Profit and Loss');
    sheet.addRow(['Profit and Loss']);
    sheet.addRow(['Example Trading Ltd']);
    sheet.addRow([]);
    sheet.addRow([null, 'Account', new Date(Date.UTC(2026, 10, 30)), new Date(Date.UTC(2026, 9, 31))]);
    sheet.addRow(['Turnover']);
    sheet.addRow([null, 'Service Income', 1200.5, 2000]);
    sheet.addRow([null, 'Rental Income', 0, -1049.01]);
    sheet.addRow(['Total Turnover', null, 1200.5, 950.99]);
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());

    const table = fanOutMonthColumns(await parseXlsx(bytes, { isHeaderCell: isKnownHeader }))!;
    expect(table.monthColumns).toEqual(['2026-10-01', '2026-11-01']);
    const result = pipeline(table);
    expect(result.counts.error ?? 0).toBe(0);
    expect(result.rows.filter((r) => r.mapped.account === 'Rental Income').map((r) => [r.mapped.period_start, r.mapped.closing_balance]))
      .toEqual([['2026-11-01', '0.00'], ['2026-10-01', '-1049.01']]);
    expect(result.rows.filter((r) => r.sourceRef === 'sheet:Profit and Loss!row:8').every((r) => r.status === 'skipped')).toBe(true);
  });
});

describe('files that are not laid out by month are left alone', () => {
  it('an ordinary trial balance', () => {
    expect(fanOutMonthColumns(csvTable('Account,Debit,Credit\nSales,,1000.00\nRent,500.00,\n'))).toBeNull();
  });
  it('a report with a single month column', () => {
    expect(fanOutMonthColumns(csvTable(',Account,Dec 2026\n,Sales,100.00\n'))).toBeNull();
  });
  it('two columns for the same month (actual against budget) — not a guess APX makes', () => {
    expect(fanOutMonthColumns(csvTable(',Account,Dec 2026,Dec 2026\n,Sales,100.00,120.00\n'))).toBeNull();
  });
  it('months with no account names beside them', () => {
    expect(fanOutMonthColumns(csvTable('Dec 2026,Nov 2026\n100.00,200.00\n'))).toBeNull();
  });
});

describe('the section each line is under (owner, 2026-12-11)', () => {
  // The layout of a Xero "P&L by month": sections in column A, accounts and sub-headings in column B.
  const REPORT = [
    'Profit and Loss,,,',
    'Example Ltd,,,',
    ',Account,Feb 2026,Jan 2026',
    'Turnover,,,',
    ',Labour Sales,"1,000.00",900.00',
    ',Interest Income,1.00,1.00',
    'Total Turnover,,"1,001.00",901.00',
    'Cost of Sales,,,',
    ',Opening Stock,0.00,50.00',
    ',Cost of Goods Sold,,',
    ',Purchase of Parts,400.00,300.00',
    ',Total Cost of Goods Sold,400.00,300.00',
    ',Labour Costs,,',
    ',Direct Wages,200.00,200.00',
    ',Advertising & Marketing,10.00,10.00',
    'Total Cost of Sales,,610.00,560.00',
    ',Gross Profit,391.00,341.00',
    'Administrative Costs,,,',
    ',Wages & Salaries,100.00,100.00',
    ',Employers Taxes,12.00,12.00',
    ',Depreciation Expense,5.00,5.00',
    ',Cleaning,3.00,3.00',
    'Total Administrative Costs,,120.00,120.00',
    'Finance Costs,,,',
    ',Bank charges & interest,2.00,2.00',
    'Total Finance Costs,,2.00,2.00',
    'Taxation,,,',
    ',Taxation,20.00,0.00',
    'Total Taxation,,20.00,0.00',
  ].join('\n');

  const table = fanOutMonthColumns(csvTable(REPORT))!;
  const sectionOf = (name: string) => table.rows.find((r) => !r.nonTabular && r.cells[0] === name)?.cells[6];

  it('keeps the outermost heading, not the sub-heading, and closes it at its total', () => {
    expect(sectionOf('Labour Sales')).toBe('Turnover');
    expect(sectionOf('Purchase of Parts')).toBe('Cost of Sales');
    expect(sectionOf('Direct Wages')).toBe('Cost of Sales');
    expect(sectionOf('Cleaning')).toBe('Administrative Costs');
    expect(sectionOf('Taxation')).toBe('Taxation');
  });

  it('categorises every line as the report groups it, narrowing by name only inside the section', () => {
    const cat = (name: string) => categoryForReportLine(name, sectionOf(name));
    expect(cat('Labour Sales')).toBe('revenue');
    expect(cat('Interest Income')).toBe('other_income');
    expect(cat('Opening Stock')).toBe('cost_of_sales');
    expect(cat('Purchase of Parts')).toBe('cost_of_sales');
    // Under Cost of Sales the report counts these in gross profit, whatever their names say.
    expect(cat('Direct Wages')).toBe('cost_of_sales');
    expect(cat('Advertising & Marketing')).toBe('cost_of_sales');
    expect(cat('Wages & Salaries')).toBe('payroll');
    expect(cat('Employers Taxes')).toBe('payroll');
    expect(cat('Depreciation Expense')).toBe('depreciation');
    expect(cat('Cleaning')).toBe('operating_expense');
    expect(cat('Bank charges & interest')).toBe('interest_expense');
    expect(cat('Taxation')).toBe('tax_expense');
  });

  it('guesses nothing without a section it knows', () => {
    expect(categoryForReportLine('Labour Sales', null)).toBe('uncategorised');
    expect(categoryForReportLine('Rent', null)).toBe('operating_expense');
    expect(categoryForReportLine('Labour Sales', 'Fixed Assets')).toBe('uncategorised');
  });
});
