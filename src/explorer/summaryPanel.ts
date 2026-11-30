import * as vscode from 'vscode';
import { KernelClient } from '../kernel/kernelProcess';
import { SummaryAction, SummaryMessage, SummaryRelation, TableResult } from '../kernel/protocol';
import { ExportChoice, Exported, exportRows, ExportSource } from '../notebook/export';
import {
  answerGridRequest,
  chartCell,
  ExportResult,
  gridWebviewHtml,
  InsertChartCell,
  InsertFilteredCell,
  isGridRequest,
} from '../notebook/gridRequests';
import { CellTarget, runInNotebook } from '../notebook/insert';
import { DUCKDB_SQL } from '../sql/language';

/**
 * The summary shown when a table or view is clicked in the Databases view, or a DataFrame in the
 * DataFrames view: one editor panel beside the notebook, reused for each, with the results grid opened
 * on its Column Explorer. The kernel loads the relation (or a sample of a large one) or the frame as a
 * stored result, so sorting, filtering, "New cell" and Export work as they do under a notebook cell.
 */
export class TableSummaryPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private relation: SummaryRelation | undefined;
  /** The last message for the webview; sent again when it (re)loads. */
  private latest: SummaryMessage | undefined;
  private ready = false;
  private loads = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly kernel: KernelClient,
  ) {}

  /** What the panel shows, for tests. */
  get current(): SummaryMessage | undefined {
    return this.latest;
  }

  async show(relation: SummaryRelation): Promise<void> {
    this.relation = relation;
    if (this.panel) {
      this.panel.reveal(undefined, true);
    } else {
      this.panel = this.createPanel();
    }
    this.panel.title = `Summary: ${relation.name}`;
    await this.load();
  }

  /** After a kernel restart (once databases are attached again): the old rows are gone. */
  reload(): void {
    if (this.panel && this.relation) void this.load();
  }

  dispose(): void {
    this.panel?.dispose();
  }

  private createPanel(): vscode.WebviewPanel {
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      'duckexplorer.summary',
      'Summary',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist] },
    );
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'duck.svg');
    this.ready = false;
    panel.webview.html = gridWebviewHtml(panel.webview, vscode.Uri.joinPath(dist, 'summary.js'), 'Summary');
    panel.webview.onDidReceiveMessage((message) => this.onMessage(message));
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.latest = undefined;
    });
    return panel;
  }

  private async load(): Promise<void> {
    const relation = this.relation!;
    const load = ++this.loads;
    this.post({ type: 'loading', relation });
    try {
      const { database, schema, name, notebook } = relation;
      const table = notebook
        ? await this.kernel.request<TableResult>('frameResult', { notebook, name })
        : await this.kernel.request<TableResult>('summarize', { database, schema, name });
      if (load === this.loads) this.post({ type: 'summary', relation, table });
    } catch (err) {
      if (load === this.loads) this.post({ type: 'error', relation, message: (err as Error).message });
    }
  }

  private post(message: SummaryMessage): void {
    this.latest = message;
    if (this.ready) void this.panel?.webview.postMessage(message);
  }

  private async onMessage(message: SummaryAction | unknown): Promise<void> {
    if (isGridRequest(message)) {
      const response = await answerGridRequest(this.kernel, message, {
        insertFilteredCell: (request) => this.insertFilteredCell(request),
        insertChartCell: (request) => this.insertChartCell(request),
        exportResult: (request) => this.exportResult(request),
      });
      await this.panel?.webview.postMessage(response);
      return;
    }
    const relation = this.relation;
    switch ((message as SummaryAction | undefined)?.type) {
      case 'ready':
        this.ready = true;
        if (this.latest) void this.panel?.webview.postMessage(this.latest);
        break;
      case 'preview':
        // Not offered for a DataFrame: the cell would bind its 100 rows to `df`, which may be the frame itself.
        if (relation && !relation.notebook) await runInNotebook(`SELECT * FROM ${relation.qualified} LIMIT 100;`);
        break;
      case 'refresh':
        if (relation) await this.load();
        break;
    }
  }

  /**
   * "New cell" in the panel's filter bar: the whole relation, filtered and sorted, in a notebook. For a
   * DataFrame, "New SQL cell" or "New Python cell", in its notebook.
   */
  private async insertFilteredCell({ resultId, filter, sort, language }: InsertFilteredCell): Promise<{}> {
    const frame = this.relation?.notebook ? this.relation : undefined;
    if (frame) {
      const cell = await this.kernel.request<{ code: string; language: 'sql' | 'python' }>('frameCell', {
        notebook: frame.notebook,
        name: frame.name,
        resultId,
        language: language ?? 'sql',
        filter,
        sort,
      });
      await runInNotebook(cell.code, cell.language === 'python' ? 'python' : DUCKDB_SQL, this.cellTarget());
      return {};
    }
    const { code } = await this.kernel.request<{ code: string }>('filteredQuery', {
      resultId,
      code: this.queryOf(resultId),
      filter,
      sort,
    });
    await runInNotebook(code, undefined, this.cellTarget());
    return {};
  }

  /** "New cell" in the panel's Chart view: a Python cell drawing the chart from the whole relation, in a notebook. */
  private async insertChartCell(request: InsertChartCell): Promise<{}> {
    await runInNotebook(await chartCell(this.kernel, request, this.queryOf(request.resultId)), 'python', this.cellTarget());
    return {};
  }

  /** A DataFrame's cells go into its own notebook: the only one whose Python has it. */
  private cellTarget(): CellTarget {
    const notebook = this.relation?.notebook;
    return notebook ? { notebook: vscode.Uri.parse(notebook) } : {};
  }

  /** The relation the panel shows, as a query; a sample's filters then apply to all of its rows. */
  private queryOf(resultId: string): string {
    const shown = this.latest?.type === 'summary' ? this.latest : undefined;
    if (shown?.table.id !== resultId) {
      throw new Error('the summary has changed since.');
    }
    return `SELECT * FROM ${shown.relation.qualified}`;
  }

  /** "Export" under the panel's grid: the relation's rows, filtered and sorted (all of them when the panel shows a sample). */
  private exportResult({ resultId, filter, sort }: ExportResult, choice?: ExportChoice): Promise<Exported | undefined> {
    const shown = this.latest?.type === 'summary' && this.latest.table.id === resultId ? this.latest : undefined;
    const name = shown?.relation.name ?? 'summary';
    const source: ExportSource = {
      title: filter ? `Export the filtered rows of ${name}` : `Export ${name}`,
      name,
      method: 'exportResult',
      params: { resultId, filter, sort },
      rerun: 'Refresh the summary',
    };
    return exportRows(this.kernel, source, choice);
  }
}
