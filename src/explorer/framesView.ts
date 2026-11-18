import * as path from 'path';
import * as vscode from 'vscode';
import { KernelClient } from '../kernel/kernelProcess';
import { ColumnInfo, FrameSummary, NOTEBOOK_TYPE, NotebookFrames, SummaryRelation } from '../kernel/protocol';
import { runInNotebook } from '../notebook/insert';
import { quoteIdentifier } from '../sql/identifiers';
import { DUCKDB_SQL } from '../sql/language';
import { formatSize, frameDescription, frameDetails } from './frameLabels';
import { columnIcon } from './schemaTree';

export type FrameNode =
  | { kind: 'notebook'; entry: NotebookFrames; label: string }
  | { kind: 'frame'; notebook: string; notebookLabel: string; frame: FrameSummary }
  | { kind: 'frameColumn'; notebook: string; frame: FrameSummary; column: ColumnInfo }
  | { kind: 'message'; text: string; icon: string };

/** How long the view waits for more cells to finish before listing again. */
const REFRESH_DELAY_MS = 400;

/**
 * The DataFrames view: the frames in each open DuckDB notebook's Python (the active notebook first),
 * which SQL cells can query by name. `df` and `-- name:` results of SQL cells are among them. Listed
 * again after cells run, while the view shows; the kernel answers beside a running cell.
 */
export class FramesView implements vscode.TreeDataProvider<FrameNode>, vscode.Disposable {
  static readonly id = 'duckexplorer.frames';
  readonly tree: vscode.TreeView<FrameNode>;
  private readonly emitter = new vscode.EventEmitter<FrameNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private latest: NotebookFrames[] = [];
  /** Something changed while the view was hidden: list again when it shows. */
  private stale = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly kernel: KernelClient) {
    this.tree = vscode.window.createTreeView(FramesView.id, { treeDataProvider: this, showCollapseAll: true });
    this.disposables = [
      this.tree,
      this.emitter,
      this.tree.onDidChangeVisibility((e) => e.visible && this.stale && this.refresh()),
      // The active notebook goes first.
      vscode.window.onDidChangeActiveNotebookEditor((editor) => {
        if (editor?.notebook.notebookType === NOTEBOOK_TYPE && this.latest.length > 1) this.refresh(true);
      }),
      vscode.workspace.onDidCloseNotebookDocument((doc) => doc.notebookType === NOTEBOOK_TYPE && this.refresh(true)),
    ];
  }

  /** The notebooks and frames listed last (of open notebooks, with frames or not), for tests. */
  get current(): readonly NotebookFrames[] {
    return this.latest;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }

  /** Lists the frames again; `soon`, after cells that may run back to back. A hidden view lists them when it shows. */
  refresh(soon = false): void {
    clearTimeout(this.timer);
    if (!this.tree.visible) {
      this.stale = true;
      return;
    }
    this.stale = false;
    if (soon) {
      this.timer = setTimeout(() => this.emitter.fire(undefined), REFRESH_DELAY_MS);
    } else {
      this.emitter.fire(undefined);
    }
  }

  async getChildren(node?: FrameNode): Promise<FrameNode[]> {
    if (!node) {
      if (!this.kernel.isRunning) {
        this.latest = [];
        return []; // shows the welcome view
      }
      try {
        const { notebooks } = await this.kernel.request<{ notebooks: NotebookFrames[] }>('listFrames');
        // A notebook closed a moment ago may not be forgotten by the kernel yet.
        const open = new Set(vscode.workspace.notebookDocuments.map((doc) => doc.uri.toString()));
        this.latest = notebooks.filter((entry) => open.has(entry.notebook));
      } catch (err) {
        return [{ kind: 'message', text: `Could not list DataFrames: ${(err as Error).message}`, icon: 'error' }];
      }
      const active = vscode.window.activeNotebookEditor?.notebook.uri.toString();
      return this.latest
        .filter((entry) => entry.frames.length > 0)
        .map((entry): FrameNode & { kind: 'notebook' } => ({ kind: 'notebook', entry, label: notebookLabel(entry.notebook) }))
        .sort((a, b) => Number(b.entry.notebook === active) - Number(a.entry.notebook === active) || a.label.localeCompare(b.label));
    }
    switch (node.kind) {
      case 'notebook': {
        const { entry, label } = node;
        const nodes: FrameNode[] = entry.frames.map((frame) => ({ kind: 'frame', notebook: entry.notebook, notebookLabel: label, frame }));
        if (entry.more > 0) nodes.push({ kind: 'message', text: `${entry.more.toLocaleString('en-US')} more not listed`, icon: 'info' });
        return nodes;
      }
      case 'frame': {
        const { notebook, frame } = node;
        const nodes: FrameNode[] = frame.columns.map((column) => ({ kind: 'frameColumn', notebook, frame, column }));
        const more = frame.columnCount - frame.columns.length;
        if (more > 0) nodes.push({ kind: 'message', text: `${more.toLocaleString('en-US')} more columns`, icon: 'info' });
        return nodes;
      }
      default:
        return [];
    }
  }

  getTreeItem(node: FrameNode): vscode.TreeItem {
    switch (node.kind) {
      case 'notebook': {
        const { entry, label } = node;
        const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `nb:${entry.notebook}`;
        const count = entry.frames.length + entry.more;
        const known = entry.frames.map((frame) => frame.bytes ?? 0).reduce((a, b) => a + b, 0);
        item.description = `${count} DataFrame${count === 1 ? '' : 's'}${known > 0 ? ` · ≈${formatSize(known)}` : ''}`;
        const uri = vscode.Uri.parse(entry.notebook);
        item.tooltip = uri.scheme === 'file' ? uri.fsPath : label;
        item.iconPath = new vscode.ThemeIcon('notebook');
        item.contextValue = 'notebook';
        return item;
      }
      case 'frame': {
        const { frame, notebookLabel } = node;
        const item = new vscode.TreeItem(frame.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `nb:${node.notebook}/f:${frame.name}`;
        item.description = frameDescription(frame);
        const tooltip = new vscode.MarkdownString(`**${frame.name}**\n\n`);
        tooltip.appendText(frameDetails(frame, notebookLabel).join('\n'));
        tooltip.appendMarkdown(`\n\nQuery it in a SQL cell of this notebook: \`SELECT * FROM ${quoteIdentifier(frame.name)}\``);
        item.tooltip = tooltip;
        item.iconPath = new vscode.ThemeIcon(frame.kind === 'relation' ? 'eye' : 'table');
        item.contextValue = 'frame';
        // A click shows the summary; the twistie still lists the columns.
        item.command = { command: 'duckexplorer.showFrame', title: 'Show Summary', arguments: [node] };
        return item;
      }
      case 'frameColumn': {
        const { column } = node;
        const item = new vscode.TreeItem(column.name, vscode.TreeItemCollapsibleState.None);
        item.id = `nb:${node.notebook}/f:${node.frame.name}/c:${column.name}`;
        item.description = column.type;
        item.tooltip = `${column.name} ${column.type}`;
        item.iconPath = new vscode.ThemeIcon(columnIcon(column.type));
        item.contextValue = 'column';
        return item;
      }
      case 'message': {
        const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon(node.icon);
        item.contextValue = 'message';
        return item;
      }
    }
  }
}

export type CellLanguage = 'sql' | 'python';

/** The kind of cell Query in New Cell wrote last, offered first the next time. */
const QUERY_LANGUAGE_KEY = 'duckexplorer.frameQueryLanguage';
const PYTHON_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Query in New Cell: a cell in the frame's notebook that selects all of it, to edit: `SELECT * FROM name`
 * or, in Python, the frame itself. Asks which unless `language` says. The cell isn't run: a SQL cell would
 * bind its rows to `df`, which may be this very frame.
 */
export async function queryInNewCell(node: FrameNode & { kind: 'frame' }, state: vscode.Memento, language?: unknown): Promise<void> {
  const { name } = node.frame;
  const sql = `SELECT * FROM ${quoteIdentifier(name)}`;
  // A name only globals() can reach (set with globals()['a b'] = …) isn't an identifier.
  const python = PYTHON_NAME.test(name) ? name : `globals()[${JSON.stringify(name)}]`;
  let chosen: CellLanguage | undefined = language === 'sql' || language === 'python' ? language : undefined;
  if (!chosen) {
    type Choice = vscode.QuickPickItem & { language: CellLanguage };
    const choices: Choice[] = [
      { label: 'SQL cell', description: sql, language: 'sql' },
      { label: 'Python cell', description: python, language: 'python' },
    ];
    if (state.get<CellLanguage>(QUERY_LANGUAGE_KEY) === 'python') choices.reverse();
    const pick = await vscode.window.showQuickPick(choices, { title: `Query ${name} in a new cell`, placeHolder: 'The kind of cell to add' });
    if (!pick) return;
    chosen = pick.language;
    await state.update(QUERY_LANGUAGE_KEY, chosen);
  }
  await runInNotebook(chosen === 'python' ? python : sql, chosen === 'python' ? 'python' : DUCKDB_SQL, {
    notebook: vscode.Uri.parse(node.notebook),
    run: false,
  });
}

/** The summary panel's view of a frame: read from its notebook's Python, cells written into that notebook. */
export function frameRelation(node: FrameNode & { kind: 'frame' }): SummaryRelation {
  const { frame } = node;
  return {
    database: node.notebookLabel,
    schema: 'Python',
    name: frame.name,
    kind: frame.kind,
    comment: null,
    qualified: quoteIdentifier(frame.name),
    notebook: node.notebook,
  };
}

/** The notebook's file name, as its editor tab shows it. */
export function notebookLabel(notebook: string): string {
  return path.posix.basename(vscode.Uri.parse(notebook).path) || notebook;
}
