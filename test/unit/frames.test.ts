import * as assert from 'assert';
import { formatSize, frameDescription, frameDetails } from '../../src/explorer/frameLabels';
import type { FrameSummary } from '../../src/kernel/protocol';

function frame(overrides: Partial<FrameSummary> = {}): FrameSummary {
  return { name: 'sales', kind: 'pandas', rows: 12_345, columnCount: 8, bytes: 3 * 1024 ** 2, columns: [], ...overrides };
}

suite('DataFrames view labels', () => {
  test('sizes in B and KB below a megabyte, then as the settings state them', () => {
    assert.strictEqual(formatSize(0), '0 B');
    assert.strictEqual(formatSize(1023), '1023 B');
    assert.strictEqual(formatSize(1024), '1 KB');
    assert.strictEqual(formatSize(500 * 1024), '500 KB');
    assert.strictEqual(formatSize(3 * 1024 ** 2), '3 MB');
    assert.strictEqual(formatSize(1536 * 1024 ** 2), '1.5 GB');
  });

  test('beside the name: kind, rows × columns, size', () => {
    assert.strictEqual(frameDescription(frame()), 'pandas · 12,345 × 8 · ≈3 MB');
    assert.strictEqual(frameDescription(frame({ kind: 'arrow', pending: true, rows: 5, columnCount: 1, bytes: 40 })), 'SQL result · 5 × 1 · ≈40 B');
    assert.strictEqual(frameDescription(frame({ kind: 'polars', rows: 0, bytes: 0 })), 'polars · 0 × 8 · ≈0 B');
    // A relation's rows aren't counted, and it holds none.
    assert.strictEqual(frameDescription(frame({ kind: 'relation', rows: null, columnCount: 1, bytes: null })), 'relation · 1 column');
  });

  test('the tooltip says what it is and what its size leaves out', () => {
    assert.deepStrictEqual(frameDetails(frame(), 'analysis.duckbook'), [
      'pandas DataFrame in analysis.duckbook',
      '12,345 rows × 8 columns',
      'About 3 MB in memory, not counting the strings and other Python objects in its columns',
    ]);
    const pending = frameDetails(frame({ kind: 'arrow', pending: true, rows: 1, columnCount: 1, bytes: 8 }), 'a.duckbook');
    assert.deepStrictEqual(pending, [
      'the result of a SQL cell in a.duckbook, an Arrow table until a Python cell runs and makes it a pandas DataFrame',
      '1 row × 1 column',
      'About 8 B in memory',
    ]);
    assert.deepStrictEqual(frameDetails(frame({ kind: 'relation', rows: null, columnCount: 2, bytes: null }), 'a.duckbook'), [
      'DuckDB relation in a.duckbook',
      '2 columns; a query that runs each time it is used, so it holds no rows',
    ]);
  });
});
