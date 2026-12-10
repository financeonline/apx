import { describe, expect, it } from 'vitest';
import { compareFigures, figureOf, figuresOf, mergeFigures } from '@/modules/imports/domain/ai-crosscheck';

/** ADR-191: the AI cross-check compares every figure APX read with the model's reading. */

const PNL = {
  columns: ['Account', 'Jan 2026', 'Feb 2026'],
  rows: [
    ['Income', '', ''],
    ['Sales', '1,200.00', '1,350.50'],
    ['Rent', '(400.00)', '-400'],
    ['Total', '800.00', '950.50'],
  ],
};

describe('figureOf', () => {
  it('reads amounts in every printed style and nothing else', () => {
    expect(figureOf('1,200.00')).toBe('1200');
    expect(figureOf('(400.00)')).toBe('-400');
    expect(figureOf('-400')).toBe('-400');
    expect(figureOf('£1,350.50')).toBe('1350.5');
    expect(figureOf('0.00')).toBe('0');
    expect(figureOf('01/02/2026')).toBeNull();
    expect(figureOf('2026-01-31')).toBeNull();
    expect(figureOf('Sales')).toBeNull();
    expect(figureOf('')).toBeNull();
    expect(figureOf(null)).toBeNull();
  });
});

describe('compareFigures', () => {
  it('matches a reading that agrees, whatever the formatting', () => {
    const ai = {
      columns: ['Account', 'Jan 2026', 'Feb 2026'],
      rows: [['Sales', '1200', '1350.5'], ['Rent', '-400.00', '(400)'], ['Total', '800', '950.50']],
    };
    expect(compareFigures(figuresOf(PNL), figuresOf(ai))).toEqual({ compared: 6, matched: 6, differences: [], differenceCount: 0 });
  });

  it('names a misread, a missed and an invented figure', () => {
    const ai = {
      columns: ['Account', 'Jan 2026', 'Feb 2026'],
      rows: [['Sales', '1,200.00', '1,530.50'], ['Rent', '(400.00)', ''], ['Total', '800.00', '950.50'], ['Bonus', '5', '']],
    };
    const result = compareFigures(figuresOf(PNL), figuresOf(ai));
    expect(result.compared).toBe(6);
    expect(result.matched).toBe(4);
    expect(result.differences).toEqual([
      { label: 'Sales', column: 'Feb 2026', file: '1350.5', ai: '1530.5' },
      { label: 'Rent', column: 'Feb 2026', file: '-400', ai: null },
      { label: 'Bonus', column: 'Jan 2026', file: null, ai: '5' },
    ]);
  });

  it('compares repeated labels position by position, and parts as one file', () => {
    const file = { columns: ['Date', 'Amount'], rows: [['01/01/2026', '10'], ['01/01/2026', '20']] };
    const first = figuresOf({ columns: ['Date', 'Amount'], rows: [['01/01/2026', '10']] });
    const second = figuresOf({ columns: ['Date', 'Amount'], rows: [['01/01/2026', '20']] });
    expect(compareFigures(figuresOf(file), mergeFigures([first, second])).matched).toBe(2);
    const swapped = figuresOf({ columns: ['Date', 'Amount'], rows: [['01/01/2026', '20'], ['01/01/2026', '10']] });
    expect(compareFigures(figuresOf(file), swapped).matched).toBe(0);
  });

  it('ignores case and spacing in labels and headers', () => {
    const ai = { columns: ['account', ' JAN 2026', 'feb  2026'], rows: [['  sales', '1200', '1350.5']] };
    expect(compareFigures(figuresOf({ columns: PNL.columns, rows: [PNL.rows[1]!] }), figuresOf(ai)).matched).toBe(2);
  });
});
