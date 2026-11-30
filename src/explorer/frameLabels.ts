// What the DataFrames view says about a frame. No vscode imports: shared with the unit tests.
import { formatBytes } from '../kernel/memory';
import type { FrameKind, FrameSummary } from '../kernel/protocol';

const KINDS: Record<FrameKind, { short: string; long: string }> = {
  pandas: { short: 'pandas', long: 'pandas DataFrame' },
  polars: { short: 'polars', long: 'polars DataFrame' },
  arrow: { short: 'Arrow', long: 'Arrow table' },
  relation: { short: 'relation', long: 'DuckDB relation' },
};

/** A frame's size: bytes and KB below a megabyte, then as the settings state sizes (MB, GB). */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  return formatBytes(bytes);
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
}

/** Beside the frame's name: what it is, its rows × columns and about how much memory it holds. */
export function frameDescription(frame: FrameSummary): string {
  const parts = [frame.pending ? 'SQL result' : KINDS[frame.kind].short];
  parts.push(frame.rows === null ? plural(frame.columnCount, 'column') : `${frame.rows.toLocaleString('en-US')} × ${frame.columnCount}`);
  if (frame.bytes !== null) parts.push(`≈${formatSize(frame.bytes)}`);
  return parts.join(' · ');
}

/** The frame's tooltip, as lines of plain text after its name. */
export function frameDetails(frame: FrameSummary, notebookLabel: string): string[] {
  const kind = frame.pending
    ? `the result of a SQL cell in ${notebookLabel}, an Arrow table until a Python cell runs and makes it a pandas DataFrame`
    : `${KINDS[frame.kind].long} in ${notebookLabel}`;
  const shape =
    frame.rows === null
      ? `${plural(frame.columnCount, 'column')}; a query that runs each time it is used, so it holds no rows`
      : `${plural(frame.rows, 'row')} × ${plural(frame.columnCount, 'column')}`;
  const lines = [kind, shape];
  if (frame.bytes !== null) {
    const objects = frame.kind === 'pandas' ? ', not counting the strings and other Python objects in its columns' : '';
    lines.push(`About ${formatSize(frame.bytes)} in memory${objects}`);
  }
  return lines;
}
