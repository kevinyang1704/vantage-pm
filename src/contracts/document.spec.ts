/**
 * DocumentProjection contract specs (BF-1f20e694).
 *
 * Covers `normalizeSummaryTableRows`: the single definition of the
 * `DocumentSummaryTable` row-width invariant shared by the DOCX and PPTX
 * summary renderers — shorter rows are right-padded, sparse rows are
 * materialized densely, and wider rows fail fast with a `RangeError`.
 */

import { describe, expect, it } from 'vitest';
import { normalizeSummaryTableRows } from './document';
import type { DocumentSummaryTable } from './document';

describe('normalizeSummaryTableRows (BF-1f20e694)', () => {
  it('keeps rectangular rows unchanged and returns a deeply frozen dense matrix', () => {
    const table: DocumentSummaryTable = {
      title: 'Delivery Status',
      columns: ['Status', 'Count'],
      rows: [
        ['Delivered', '4'],
        ['In progress', '7'],
      ],
    };

    const normalized = normalizeSummaryTableRows(table);

    expect(normalized).toEqual([
      ['Delivered', '4'],
      ['In progress', '7'],
    ]);
    expect(Object.isFrozen(normalized)).toBe(true);
    for (const row of normalized) {
      expect(Object.isFrozen(row)).toBe(true);
      expect(row).toHaveLength(2);
      expect(row.every((cell) => typeof cell === 'string')).toBe(true);
    }
  });

  it('right-pads short rows with empty strings without losing data', () => {
    const table: DocumentSummaryTable = {
      title: 'Short Rows',
      columns: ['A', 'B', 'C'],
      rows: [['only-first'], []],
    };

    const normalized = normalizeSummaryTableRows(table);

    expect(normalized).toEqual([
      ['only-first', '', ''],
      ['', '', ''],
    ]);
    for (const row of normalized) expect(row).toHaveLength(3);
  });

  it('materializes mutable and frozen sparse rows into dense frozen rows', () => {
    const mutableSparse = new Array<string>(2);
    mutableSparse[1] = 'second';
    const frozenSource = new Array<string>(2);
    frozenSource[1] = 'second';
    const frozenSparse: readonly string[] = Object.freeze(frozenSource);
    expect(0 in mutableSparse).toBe(false);
    expect(0 in frozenSparse).toBe(false);

    const normalized = normalizeSummaryTableRows({
      title: 'Sparse Rows',
      columns: ['A', 'B'],
      rows: [mutableSparse, frozenSparse],
    });

    expect(normalized).toEqual([
      ['', 'second'],
      ['', 'second'],
    ]);
    for (const row of normalized) {
      expect(Object.isFrozen(row)).toBe(true);
      expect(row).toHaveLength(2);
      // Dense: every declared index is an own string property, not a hole.
      for (let index = 0; index < 2; index += 1) {
        expect(index in row).toBe(true);
        expect(typeof row[index]).toBe('string');
      }
    }
    // The caller's arrays are never mutated.
    expect(0 in mutableSparse).toBe(false);
    expect(mutableSparse).toHaveLength(2);
    expect(0 in frozenSource).toBe(false);
  });

  it('accepts 0-column tables with no rows and with an empty row', () => {
    expect(normalizeSummaryTableRows({ title: 'No Rows', columns: [], rows: [] })).toEqual([]);
    expect(normalizeSummaryTableRows({ title: 'Empty Row', columns: [], rows: [[]] })).toEqual([[]]);
  });

  it('throws RangeError when a row is wider than the declared columns', () => {
    const table: DocumentSummaryTable = { title: 'Wide', columns: ['A'], rows: [['first', 'second']] };

    expect(() => normalizeSummaryTableRows(table)).toThrowError(RangeError);
    expect(() => normalizeSummaryTableRows(table)).toThrowError(
      'Summary table "Wide" row 0 has 2 cells, exceeding the 1 declared column.',
    );
  });

  it('reports the 0-based index of the offending row', () => {
    const table: DocumentSummaryTable = {
      title: 'Second Row Wide',
      columns: ['A'],
      rows: [['fine'], ['first', 'second']],
    };

    expect(() => normalizeSummaryTableRows(table)).toThrowError(
      'Summary table "Second Row Wide" row 1 has 2 cells, exceeding the 1 declared column.',
    );
  });

  it('rejects a non-empty row on a 0-column table', () => {
    const table: DocumentSummaryTable = { title: 'No Columns', columns: [], rows: [['orphan']] };

    expect(() => normalizeSummaryTableRows(table)).toThrowError(RangeError);
    expect(() => normalizeSummaryTableRows(table)).toThrowError(
      'Summary table "No Columns" row 0 has 1 cell, exceeding the 0 declared columns.',
    );
  });

  it('sanitizes the title and never embeds cell text in the error message', () => {
    const table: DocumentSummaryTable = {
      title: 'Private\u0000Title\u0007',
      columns: ['A'],
      rows: [['SECRET-CELL-VALUE', 'SECRET-TRAILING-CELL']],
    };

    let message = '';
    try {
      normalizeSummaryTableRows(table);
      throw new Error('expected normalizeSummaryTableRows to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(RangeError);
      message = (error as RangeError).message;
    }

    expect(message).toBe('Summary table "PrivateTitle" row 0 has 2 cells, exceeding the 1 declared column.');
    expect(message).not.toContain('SECRET-CELL-VALUE');
    expect(message).not.toContain('SECRET-TRAILING-CELL');
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(message)).toBe(false);
  });
});
