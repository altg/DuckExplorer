import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { EXTENSION_ID } from './extensionId';

const SAMPLES = path.resolve(__dirname, '..', '..', 'samples');
const TABLE_MIME = 'application/vnd.duckexplorer.table+json';
const PLOTLY_MIME = 'application/vnd.duckexplorer.plotly+json';
const VEGALITE_MIME = 'application/vnd.duckexplorer.vegalite+json';

async function waitFor(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function mimes(cell: vscode.NotebookCell): string[] {
  return cell.outputs.flatMap((output) => output.items.map((item) => item.mime));
}

function describeFailure(cell: vscode.NotebookCell): string {
  const texts = cell.outputs.flatMap((o) => o.items.map((i) => `${i.mime}: ${Buffer.from(i.data).toString('utf8').slice(0, 500)}`));
  return `cell ${cell.index} (${cell.document.languageId}) failed:\n${texts.join('\n')}`;
}

suite('DuckExplorer notebook', () => {
  let workDir: string;

  suiteSetup(() => {
    assert.ok(fs.existsSync(path.join(SAMPLES, 'demo.duckdb')), 'Run `python samples/make_sample_db.py` first');
    // Work on a copy so saving outputs doesn't touch the checked-in demo notebook.
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckexplorer-test-'));
    const source = fs.readFileSync(path.join(SAMPLES, 'demo.duckbook'), 'utf8');
    const dbPath = path.join(SAMPLES, 'demo.duckdb').replace(/'/g, "''");
    fs.writeFileSync(path.join(workDir, 'demo.duckbook'), source.replace("'demo.duckdb'", `'${dbPath.replace(/\\/g, '\\\\')}'`));
  });

  test('runs every cell of the demo notebook and saves the outputs', async () => {
    const uri = vscode.Uri.file(path.join(workDir, 'demo.duckbook'));
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    await vscode.window.showNotebookDocument(notebook);
    await vscode.commands
      .executeCommand('notebook.selectKernel', { id: 'duckexplorer-kernel', extension: EXTENSION_ID })
      .then(undefined, () => undefined);

    const codeCells = notebook.getCells().filter((c) => c.kind === vscode.NotebookCellKind.Code);
    await vscode.commands.executeCommand('notebook.execute', notebook.uri);
    await waitFor(
      () => codeCells.every((c) => c.executionSummary?.success !== undefined),
      150_000,
      'all cells to finish',
    );

    for (const cell of codeCells) {
      assert.strictEqual(cell.executionSummary?.success, true, describeFailure(cell));
    }
    const byLanguage = codeCells.map((c) => [c.document.languageId, mimes(c)] as const);
    assert.deepStrictEqual(byLanguage, [
      ['duckdb-sql', ['text/plain']],
      ['duckdb-sql', [TABLE_MIME]],
      ['python', [PLOTLY_MIME]],
      ['duckdb-sql', [TABLE_MIME]],
      ['python', ['image/png']],
      ['python', [TABLE_MIME]],
      ['duckdb-sql', [TABLE_MIME]],
      ['python', [VEGALITE_MIME]],
      ['duckdb-sql', [TABLE_MIME]],
      ['duckdb-sql', [TABLE_MIME]],
    ]);

    const big = JSON.parse(Buffer.from(codeCells[8].outputs[0].items[0].data).toString('utf8'));
    assert.strictEqual(big.rowCount, 300_107);
    assert.strictEqual(big.rows.length, big.pageSize);

    // The CTE query of the live preview section: the top three customers of each country, and a CTE's rows
    // in its live preview with the cursor in that CTE.
    const ranked = JSON.parse(Buffer.from(codeCells[9].outputs[0].items[0].data).toString('utf8'));
    assert.deepStrictEqual(ranked.columns.map((c: any) => c.name), ['country', 'country_rank', 'name', 'segment', 'orders', 'revenue']);
    assert.strictEqual(ranked.rowCount, 36);
    const cteCell = codeCells[9].document;
    const cursor = cteCell.positionAt(cteCell.getText().indexOf('c.segment'));
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const preview = await api.livePreview.previewNow({ document: cteCell, selection: new vscode.Selection(cursor, cursor) });
    assert.deepStrictEqual(
      [preview.source.label, preview.source.cte, preview.source.ctes],
      [`demo.duckbook, cell ${codeCells[9].index + 1}`, 'customer_revenue', ['order_revenue', 'customer_revenue', 'ranked']],
    );
    assert.deepStrictEqual(preview.table.columns.map((c: any) => c.name), ['customer_id', 'country', 'segment', 'name', 'orders', 'revenue']);
    assert.deepStrictEqual([preview.table.rowCount, preview.table.truncated], [100, true]);

    await notebook.save();
    const saved = JSON.parse(fs.readFileSync(uri.fsPath, 'utf8'));
    const savedMimes = saved.cells
      .filter((c: any) => c.kind === 'code')
      .map((c: any) => c.outputs?.[0]?.items?.[0]?.mime);
    assert.deepStrictEqual(savedMimes, byLanguage.map(([, m]) => m[0]));
    // DuckDB SQL cells are `sql` in the file, as before they had their own language.
    const savedLanguages = saved.cells.filter((c: any) => c.kind === 'code').map((c: any) => c.language);
    assert.deepStrictEqual(savedLanguages, byLanguage.map(([language]) => (language === 'duckdb-sql' ? 'sql' : language)));
  });

  test('SQL cells open as DuckDB SQL, whatever the file says, and save as sql', async () => {
    const file = path.join(workDir, 'languages.duckbook');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        cells: [
          { kind: 'markdown', language: 'markdown', source: '# Languages' },
          { kind: 'code', language: 'sql', source: 'SELECT 1 AS saved_as_sql LIMIT 100' },
          { kind: 'code', source: 'SELECT 2 AS no_language' },
          { kind: 'code', language: 'duckdb-sql', source: 'SELECT 3 AS duckdb_sql' },
          { kind: 'code', language: 'python', source: 'x = 1' },
        ],
      }),
    );
    const notebook = await vscode.workspace.openNotebookDocument(vscode.Uri.file(file));
    assert.deepStrictEqual(
      notebook.getCells().map((c) => c.document.languageId),
      ['markdown', 'duckdb-sql', 'duckdb-sql', 'duckdb-sql', 'python'],
    );
    const edit = new vscode.WorkspaceEdit();
    edit.set(notebook.uri, [vscode.NotebookEdit.insertCells(5, [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT 4', 'duckdb-sql')])]);
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(await notebook.save());
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(saved.cells.map((c: any) => c.language), ['markdown', 'sql', 'sql', 'sql', 'python', 'sql']);
  });

  test('a sql cell added to a DuckDB notebook becomes DuckDB SQL, and runs', async () => {
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT 1', 'duckdb-sql')]),
    );
    await vscode.window.showNotebookDocument(notebook);
    // As a cell pasted from another notebook would be.
    const edit = new vscode.WorkspaceEdit();
    edit.set(notebook.uri, [vscode.NotebookEdit.insertCells(1, [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT 42 AS pasted LIMIT 100', 'sql')])]);
    assert.ok(await vscode.workspace.applyEdit(edit));
    await waitFor(() => notebook.cellAt(1).document.languageId === 'duckdb-sql', 10_000, 'the cell to become DuckDB SQL');
    const cell = notebook.cellAt(1);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 1, end: 2 }], document: notebook.uri });
    await waitFor(() => cell.executionSummary?.success !== undefined, 60_000, 'the cell to run');
    assert.strictEqual(cell.executionSummary?.success, true, describeFailure(cell));
    assert.deepStrictEqual(JSON.parse(Buffer.from(cell.outputs[0].items[0].data).toString('utf8')).rows, [['42']]);
  });

  test('a Python cell shows its output while it runs', async () => {
    const code = "import time\nprint('first', flush=True)\ntime.sleep(4)\nprint('second')\n42";
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([new vscode.NotebookCellData(vscode.NotebookCellKind.Code, code, 'python')]),
    );
    await vscode.window.showNotebookDocument(notebook);
    const cell = notebook.cellAt(0);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
    const text = () => cell.outputs.flatMap((o) => o.items.map((i) => Buffer.from(i.data).toString('utf8'))).join('');
    await waitFor(() => text().includes('first'), 60_000, 'the first line');
    assert.strictEqual(cell.executionSummary?.success, undefined, 'the first line shows before the cell is done');
    await waitFor(() => cell.executionSummary?.success !== undefined, 30_000, 'the cell to finish');
    assert.strictEqual(cell.executionSummary?.success, true, describeFailure(cell));
    // As if the outputs had come at once: one stdout item, then the value.
    assert.deepStrictEqual(
      cell.outputs.map((o) => o.items.map((i) => [i.mime, Buffer.from(i.data).toString('utf8')])),
      [[['application/vnd.code.notebook.stdout', 'first\nsecond\n']], [['text/plain', '42']]],
    );
  });

  test('running a SQL cell of comments only writes the SQL they describe, then runs it', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const asked: string[] = [];
    const model = {
      id: 'test-model',
      name: 'Test Model',
      vendor: 'tests',
      family: 'test',
      sendRequest: async (messages: vscode.LanguageModelChatMessage[]) => {
        asked.push(messages[messages.length - 1].content.map((part: any) => part.value ?? '').join(''));
        return { text: (async function* () { yield '```sql\nSELECT 6 * 7 AS answer\n```'; })() };
      },
    };
    const models = api.sqlWriter.models;
    api.sqlWriter.models = async () => [model];
    try {
      const notebook = await vscode.workspace.openNotebookDocument(
        'duckexplorer-notebook',
        new vscode.NotebookData([new vscode.NotebookCellData(vscode.NotebookCellKind.Code, '-- the answer to everything\n\n', 'duckdb-sql')]),
      );
      await vscode.window.showNotebookDocument(notebook);
      const cell = notebook.cellAt(0);
      // A lens above the comment offers it too.
      const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', cell.document.uri);
      assert.ok(
        lenses.some((lens) => lens.command?.command === 'duckexplorer.writeSql' && lens.command.arguments?.[0] === 'the answer to everything'),
        JSON.stringify(lenses.map((lens) => lens.command)),
      );
      // Without a language model, the cell says so.
      api.sqlWriter.models = async () => [];
      await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
      await waitFor(() => cell.executionSummary?.success === false, 30_000, 'the cell to fail');
      const error = JSON.parse(Buffer.from(cell.outputs[0].items[0].data).toString('utf8'));
      assert.deepStrictEqual([error.name, /^No language model is available/.test(error.message)], ['No SQL written', true], error.message);
      assert.strictEqual(cell.document.getText(), '-- the answer to everything\n\n');

      api.sqlWriter.models = async () => [model];
      await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
      await waitFor(() => cell.executionSummary?.success === true && cell.outputs.length > 0, 60_000, 'the written query to run');
      assert.match(asked[0], /^Write one DuckDB .*\n\nthe answer to everything\n/);
      assert.strictEqual(cell.document.getText(), '-- the answer to everything\nSELECT 6 * 7 AS answer;\n\n');
      assert.deepStrictEqual(mimes(cell), [TABLE_MIME]);
      assert.deepStrictEqual(JSON.parse(Buffer.from(cell.outputs[0].items[0].data).toString('utf8')).rows, [['42']]);
    } finally {
      api.sqlWriter.models = models;
    }
  });

  test('a chart from the Chart view becomes a Python cell below the result', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const source = "SELECT 'kind ' || (range % 4) AS kind, range AS amount FROM range(100)";
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([new vscode.NotebookCellData(vscode.NotebookCellKind.Code, source, 'duckdb-sql')]),
    );
    const editor = await vscode.window.showNotebookDocument(notebook);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
    await waitFor(() => notebook.cellAt(0).executionSummary?.success !== undefined, 60_000, 'the cell to finish');
    const table = JSON.parse(Buffer.from(notebook.cellAt(0).outputs[0].items[0].data).toString('utf8'));

    const filter = { conditions: [{ column: 0, op: 'ne', value: 'kind 3' }] };
    const preview = await api.kernel.request('chartSpec', { resultId: table.id, filter });
    assert.deepStrictEqual(preview.chart, { mark: 'bar', x: 0, y: 1, aggregate: 'sum', color: null, timeUnit: 'none' });
    assert.deepStrictEqual(
      preview.spec.data.values.map((v: any) => [v.kind, v.amount]),
      [['kind 2', 1250], ['kind 1', 1225], ['kind 0', 1200]],
    );

    await api.controller.insertChartCell(editor, { type: 'insertChartCell', requestId: 0, resultId: table.id, chart: preview.chart, filter });
    const added = notebook.cellAt(1);
    assert.strictEqual(added.document.languageId, 'python');
    assert.match(added.document.getText(), /^import altair as alt\n/);
    assert.match(added.document.getText(), /WHERE kind IS DISTINCT FROM 'kind 3'/);
    await waitFor(() => added.executionSummary?.success !== undefined, 60_000, 'the chart cell to run');
    assert.strictEqual(added.executionSummary?.success, true, describeFailure(added));
    assert.deepStrictEqual(mimes(added), [VEGALITE_MIME]);
    const spec = JSON.parse(Buffer.from(added.outputs[0].items[0].data).toString('utf8'));
    assert.deepStrictEqual(Object.values(spec.datasets)[0], preview.spec.data.values);
  });

  test('a SQL error is reported on the cell', async () => {
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT * FROM table_that_does_not_exist', 'duckdb-sql'),
      ]),
    );
    await vscode.window.showNotebookDocument(notebook);
    const cell = notebook.cellAt(0);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
    await waitFor(() => cell.executionSummary?.success !== undefined, 60_000, 'the cell to finish');
    assert.strictEqual(cell.executionSummary?.success, false);
    const error = JSON.parse(Buffer.from(cell.outputs[0].items[0].data).toString('utf8'));
    assert.strictEqual(error.name, 'CatalogException');
    assert.match(error.message, /table_that_does_not_exist/);
  });

  test('the kernel serves sorted and filtered pages and column statistics for a result', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT range AS n, range % 3 AS k FROM range(1000)', 'duckdb-sql'),
      ]),
    );
    await vscode.window.showNotebookDocument(notebook);
    const cell = notebook.cellAt(0);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
    await waitFor(() => cell.executionSummary?.success !== undefined, 60_000, 'the cell to finish');
    const table = JSON.parse(Buffer.from(cell.outputs[0].items[0].data).toString('utf8'));

    const { rows } = await api.kernel.request('fetchPage', {
      resultId: table.id,
      offset: 0,
      limit: 3,
      sort: { column: 0, descending: true },
    });
    assert.deepStrictEqual(rows, [['999', '0'], ['998', '2'], ['997', '1']]);

    const filter = { conditions: [{ column: 1, op: 'eq', value: '2' }], where: 'n < 100' };
    const filtered = await api.kernel.request('fetchPage', { resultId: table.id, offset: 0, limit: 3, filter });
    assert.deepStrictEqual(filtered, { rows: [['2', '2'], ['5', '2'], ['8', '2']], rowCount: 33 });
    const filteredProfile = await api.kernel.request('profileResult', { resultId: table.id, filter });
    assert.strictEqual(filteredProfile.rowCount, 33);
    await assert.rejects(
      api.kernel.request('fetchPage', { resultId: table.id, offset: 0, limit: 3, filter: { conditions: [], where: 'm < 1' } }),
      (err: any) => err.code === 'invalid' && /Binder Error/.test(err.message),
    );

    const profile = await api.kernel.request('profileResult', { resultId: table.id });
    assert.strictEqual(profile.rowCount, 1000);
    assert.deepStrictEqual(
      profile.columns[1].histogram.map((bar: any) => [bar.start, bar.count]),
      [['0', 334], ['1', 333], ['2', 333]],
    );
  });

  test('a filtered result becomes a new SQL cell below its own', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const source = '-- name: numbers\nSELECT range AS n, range % 3 AS k FROM range(1000);';
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, source, 'duckdb-sql'),
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT 1 AS later', 'duckdb-sql'),
      ]),
    );
    const editor = await vscode.window.showNotebookDocument(notebook);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
    await waitFor(() => notebook.cellAt(0).executionSummary?.success !== undefined, 60_000, 'the cell to finish');
    const table = JSON.parse(Buffer.from(notebook.cellAt(0).outputs[0].items[0].data).toString('utf8'));

    const filter = { conditions: [{ column: 1, op: 'eq', value: '2' }], where: 'n < 100' };
    const sort = { column: 0, descending: true };
    const { where } = await api.kernel.request('filterSql', { resultId: table.id, filter });
    assert.strictEqual(where, 'k = 2 AND (n < 100)');

    await api.controller.insertFilteredCell(editor, { type: 'insertFilteredCell', requestId: 0, resultId: table.id, filter, sort });
    assert.strictEqual(notebook.cellCount, 3);
    const added = notebook.cellAt(1);
    assert.strictEqual(added.document.languageId, 'duckdb-sql');
    assert.strictEqual(
      added.document.getText(),
      'SELECT *\nFROM (\nSELECT range AS n, range % 3 AS k FROM range(1000)\n)\nWHERE k = 2 AND (n < 100)\nORDER BY n DESC NULLS LAST',
    );
    await waitFor(() => added.executionSummary?.success !== undefined, 60_000, 'the new cell to run');
    assert.strictEqual(added.executionSummary?.success, true);
    const rerun = JSON.parse(Buffer.from(added.outputs[0].items[0].data).toString('utf8'));
    assert.strictEqual(rerun.rowCount, 33);
    assert.deepStrictEqual(rerun.rows.slice(0, 2), [['98', '2'], ['95', '2']]);
  });

  test('Export writes a result to a file, filtered and sorted like the grid', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, "SELECT range AS n, range % 3 AS k, 'n=' || range AS label FROM range(1000)", 'duckdb-sql'),
      ]),
    );
    const editor = await vscode.window.showNotebookDocument(notebook);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
    await waitFor(() => notebook.cellAt(0).executionSummary?.success !== undefined, 60_000, 'the cell to finish');
    const table = JSON.parse(Buffer.from(notebook.cellAt(0).outputs[0].items[0].data).toString('utf8'));
    const request = {
      type: 'exportResult',
      requestId: 0,
      resultId: table.id,
      filter: { conditions: [{ column: 1, op: 'eq', value: '2' }], where: 'n < 100' },
      sort: { column: 0, descending: true },
    };

    const csv = vscode.Uri.file(path.join(workDir, 'filtered numbers.csv'));
    const exported = await api.controller.exportResult(editor, request, { format: 'csv', uri: csv });
    assert.deepStrictEqual([exported.uri.fsPath, exported.rowCount], [csv.fsPath, 33]);
    const lines = fs.readFileSync(csv.fsPath, 'utf8').trim().split(/\r?\n/);
    assert.strictEqual(lines.length, 34);
    assert.deepStrictEqual(lines.slice(0, 3), ['n,k,label', '98,2,n=98', '95,2,n=95']);
    assert.strictEqual(lines[33], '2,2,n=2');

    const parquet = vscode.Uri.file(path.join(workDir, "it's numbers.parquet"));
    assert.strictEqual((await api.controller.exportResult(editor, request, { format: 'parquet', uri: parquet })).rowCount, 33);
    const back = await api.kernel.request('executeSql', {
      notebook: 'export-test',
      code: `SELECT count(*) AS rows, max(n) AS top, typeof(any_value(k)) AS type FROM '${parquet.fsPath.replace(/'/g, "''")}'`,
    });
    assert.deepStrictEqual(back.outputs[0].table.rows, [['33', '98', 'BIGINT']]);

    // A result the kernel no longer holds: the grid is told so (and the user is asked to run the cell again).
    await assert.rejects(
      api.controller.exportResult(editor, { ...request, resultId: 'gone-1' }, { format: 'csv', uri: csv }),
      (err: any) => err.code === 'expired',
    );
  });

  test('a result larger than the memory limit is cut off, and its export says so', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const config = vscode.workspace.getConfiguration('duckexplorer');
    await config.update('maxResultMemory', 1, vscode.ConfigurationTarget.Global);
    try {
      // The settings listener reconfigures the kernel too; this makes sure it has before the cell runs.
      await api.kernel.reconfigure();
      const notebook = await vscode.workspace.openNotebookDocument(
        'duckexplorer-notebook',
        new vscode.NotebookData([
          new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'SELECT range AS n, md5(range::VARCHAR) AS h FROM range(10000000000)', 'duckdb-sql'),
        ]),
      );
      const editor = await vscode.window.showNotebookDocument(notebook);
      const cell = notebook.cellAt(0);
      await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
      await waitFor(() => cell.executionSummary?.success !== undefined, 60_000, 'the cell to finish');
      assert.strictEqual(cell.executionSummary?.success, true, describeFailure(cell));
      const table = JSON.parse(Buffer.from(cell.outputs[0].items[0].data).toString('utf8'));
      assert.deepStrictEqual([table.truncated, table.memoryLimitMb], [true, 0.5]);
      assert.ok(table.rowCount > 0 && table.rowCount < 1_000_000, String(table.rowCount));

      const csv = vscode.Uri.file(path.join(workDir, 'cut off.csv'));
      const request = { type: 'exportResult', requestId: 0, resultId: table.id };
      const exported = await api.controller.exportResult(editor, request, { format: 'csv', uri: csv });
      assert.deepStrictEqual([exported.rowCount, exported.truncated], [table.rowCount, true]);

      // The status bar's memory figures, and Free Result Memory.
      const before = await api.kernel.request('memoryInfo');
      assert.ok(before.results.count >= 1 && before.results.limitBytes === 1024 ** 2, JSON.stringify(before));
      assert.ok(before.processBytes > 0, JSON.stringify(before));
      await vscode.commands.executeCommand('duckexplorer.freeResultMemory');
      assert.strictEqual((await api.kernel.request('memoryInfo')).results.count, 0);
    } finally {
      await config.update('maxResultMemory', undefined, vscode.ConfigurationTarget.Global);
      await api.kernel.reconfigure();
    }
  });

  test('the schema tree lists attached databases down to columns', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const { alias } = await api.kernel.request('attach', { path: path.join(SAMPLES, 'demo.duckdb'), readOnly: true });
    const roots: any[] = await api.tree.getChildren();
    const demo = roots.find((n) => n.kind === 'database' && n.db.name === alias);
    assert.ok(demo, `database ${alias} in ${roots.map((n) => n.db?.name)}`);
    assert.match(String(api.tree.getTreeItem(demo).description), /demo\.duckdb · read-only/);

    const [main] = await api.tree.getChildren(demo);
    const relations: any[] = await api.tree.getChildren(main);
    assert.deepStrictEqual(
      relations.map((n) => n.relation.name),
      ['customers', 'order_items', 'order_totals', 'orders', 'products'],
    );
    const orders = relations.find((n) => n.relation.name === 'orders');
    assert.strictEqual(api.tree.getTreeItem(orders).description, '120,000 rows');
    const columns: any[] = await api.tree.getChildren(orders);
    assert.deepStrictEqual(
      columns.map((n) => `${n.column.name} ${n.column.type}`),
      ['order_id BIGINT', 'customer_id BIGINT', 'order_date DATE', 'status VARCHAR', 'channel VARCHAR'],
    );

    // Show SQL on a view: its definition, a clause per line, in a read-only SQL editor.
    const totals = relations.find((n) => n.relation.name === 'order_totals');
    const editor = await vscode.commands.executeCommand<vscode.TextEditor>('duckexplorer.showViewSql', totals);
    const { document } = editor;
    assert.strictEqual(document.languageId, 'duckdb-sql');
    assert.match(document.uri.path, /order_totals\.sql$/);
    const lines = document.getText().split('\n');
    assert.match(lines[0], /^-- The view .*order_totals as DuckDB keeps it/);
    assert.strictEqual(lines[1], 'CREATE VIEW order_totals AS');
    assert.strictEqual(lines[2], 'SELECT');
    assert.ok(lines.includes('    count_star() AS items,'), document.getText());
    assert.ok(lines.includes('GROUP BY ALL;'), document.getText());
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    // A table has no SQL to show.
    assert.strictEqual(await vscode.commands.executeCommand('duckexplorer.showViewSql', orders), undefined);
  });

  test('SQL cells complete tables, columns, DataFrames and functions, and show parameter hints', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const { alias } = await api.kernel.request('attach', { path: path.join(SAMPLES, 'demo.duckdb'), readOnly: true });
    await api.kernel.request('executeSql', { notebook: 'completion-test', code: `USE ${alias}` });
    api.catalog.invalidate();

    // `|` marks where completions are asked for.
    const probes = [
      'SELECT * FROM |',
      'SELECT o.| FROM orders o JOIN customers c USING (customer_id)',
      'SELECT | FROM orders o JOIN customers c USING (customer_id)',
      'SELECT t.| FROM targets t',
      'WITH m AS (SELECT order_id, status AS state FROM orders) SELECT m.| FROM m',
      "SELECT date_diff('day', order_date, |) FROM orders",
    ];
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, "import pandas as pd\ntargets = pd.DataFrame({'category': ['x'], 'goal': [1]})", 'python'),
        ...probes.map((probe) => new vscode.NotebookCellData(vscode.NotebookCellKind.Code, probe.replace('|', ''), 'duckdb-sql')),
      ]),
    );
    await vscode.window.showNotebookDocument(notebook);
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: notebook.uri });
    await waitFor(() => notebook.cellAt(0).executionSummary?.success !== undefined, 60_000, 'the Python cell to finish');

    const where = (i: number) => notebook.cellAt(i + 1).document.positionAt(probes[i].indexOf('|'));
    const labels = async (i: number) => {
      const list = await vscode.commands.executeCommand<vscode.CompletionList>(
        'vscode.executeCompletionItemProvider',
        notebook.cellAt(i + 1).document.uri,
        where(i),
      );
      return list.items.map((item) => (typeof item.label === 'string' ? item.label : item.label.label));
    };

    const tables = await labels(0);
    for (const name of ['orders', 'customers', 'order_totals', 'targets', 'read_csv']) {
      assert.ok(tables.includes(name), `${name} in ${tables.slice(0, 40)}`);
    }
    assert.deepStrictEqual(await labels(1), ['order_id', 'customer_id', 'order_date', 'status', 'channel']);
    const columns = await labels(2);
    for (const name of ['status', 'country', 'segment', 'o', 'c', 'date_trunc', 'WHERE']) {
      assert.ok(columns.includes(name), `${name} in ${columns.slice(0, 40)}`);
    }
    assert.ok(!columns.includes('goal'));
    assert.deepStrictEqual(await labels(3), ['category', 'goal']);
    assert.deepStrictEqual(await labels(4), ['order_id', 'state']);

    const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
      'vscode.executeSignatureHelpProvider',
      notebook.cellAt(6).document.uri,
      where(5),
    );
    const active = help.signatures[help.activeSignature];
    assert.match(active.label, /^date_diff\(part VARCHAR, startdate \w+, enddate \w+\) → BIGINT$/);
    assert.strictEqual(help.activeParameter, 2);
  });

  test('clicking a table in the tree opens its summary', async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const { alias } = await api.kernel.request('attach', { path: path.join(workDir, 'summary.duckdb') });
    try {
      await api.kernel.request('executeSql', {
        notebook: 'summary-test',
        code: `CREATE TABLE ${alias}.main.items AS SELECT range AS id, 'item ' || (range % 4) AS label FROM range(50)`,
      });
      const roots: any[] = await api.tree.getChildren();
      const [main] = await api.tree.getChildren(roots.find((n) => n.kind === 'database' && n.db.name === alias));
      const [items] = await api.tree.getChildren(main);
      const { command } = api.tree.getTreeItem(items);
      assert.strictEqual(command?.command, 'duckexplorer.showSummary');

      await vscode.commands.executeCommand(command!.command, ...(command!.arguments ?? []));
      await waitFor(() => api.summary.current?.type === 'summary', 30_000, 'the summary');
      // The panel's page (a module script and its chunks) runs: it says it is ready.
      await waitFor(() => (api.summary as any).ready === true, 30_000, 'the summary page to load');
      const { relation, table } = api.summary.current;
      assert.deepStrictEqual([relation.database, relation.name, relation.kind], [alias, 'items', 'table']);
      assert.strictEqual(table.rowCount, 50);
      const profile = await api.kernel.request('profileResult', { resultId: table.id });
      assert.deepStrictEqual(
        profile.columns[1].top.map((t: any) => [t.value, t.count]),
        [['item 0', 13], ['item 1', 13], ['item 2', 12], ['item 3', 12]],
      );
      // The tab model is updated asynchronously.
      const summaryTab = () =>
        vscode.window.tabGroups.all
          .flatMap((group) => group.tabs)
          .some((tab) => tab.input instanceof vscode.TabInputWebview && tab.label === 'Summary: items');
      await waitFor(summaryTab, 10_000, 'the summary tab');

      // "New cell" in the panel's filter bar: the whole table, filtered, in a visible notebook.
      const filter = { conditions: [{ column: 1, op: 'eq', value: 'item 2' }] };
      await (api.summary as any).insertFilteredCell({ type: 'insertFilteredCell', requestId: 0, resultId: table.id, filter });
      const added = () =>
        vscode.workspace.notebookDocuments
          .flatMap((doc) => doc.getCells())
          .find((cell) => cell.document.getText().endsWith("WHERE label = 'item 2'"));
      await waitFor(() => added()?.executionSummary?.success !== undefined, 30_000, 'the new cell to run');
      assert.strictEqual(added()!.executionSummary?.success, true);
      assert.strictEqual(JSON.parse(Buffer.from(added()!.outputs[0].items[0].data).toString('utf8')).rowCount, 12);

      // Export under the panel's grid, and on the table in the tree.
      const csv = vscode.Uri.file(path.join(workDir, 'items.csv'));
      const sort = { column: 0, descending: true };
      const request = { type: 'exportResult', requestId: 0, resultId: table.id, filter, sort };
      assert.strictEqual((await (api.summary as any).exportResult(request, { format: 'csv', uri: csv })).rowCount, 12);
      assert.deepStrictEqual(fs.readFileSync(csv.fsPath, 'utf8').split(/\r?\n/).slice(0, 3), ['id,label', '46,item 2', '42,item 2']);
      const parquet = vscode.Uri.file(path.join(workDir, 'items.parquet'));
      const whole = await vscode.commands.executeCommand<any>('duckexplorer.exportTable', items, { format: 'parquet', uri: parquet });
      assert.strictEqual(whole.rowCount, 50);
      assert.ok(fs.statSync(parquet.fsPath).size > 0);
    } finally {
      await api.kernel.request('detach', { alias });
    }
  });

  test("the DataFrames view lists a notebook's frames, opens one, queries and deletes them", async () => {
    const api = await vscode.extensions.getExtension(EXTENSION_ID)!.activate();
    const notebook = await vscode.workspace.openNotebookDocument(
      'duckexplorer-notebook',
      new vscode.NotebookData([
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, '-- name: totals\nSELECT range AS id, range * 2 AS twice FROM range(20)', 'duckdb-sql'),
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, "import pyarrow as pa\nlabels = pa.table({'label': ['a', 'b', 'c']})", 'python'),
      ]),
    );
    await vscode.window.showNotebookDocument(notebook);
    await vscode.commands.executeCommand('notebook.execute', notebook.uri);
    const cells = notebook.getCells();
    await waitFor(() => cells.every((c) => c.executionSummary?.success !== undefined), 60_000, 'the cells to run');
    cells.forEach((cell) => assert.strictEqual(cell.executionSummary?.success, true, describeFailure(cell)));

    const framesOf = async () => {
      const roots: any[] = await api.frames.getChildren();
      const ours = roots.find((node) => node.kind === 'notebook' && node.entry.notebook === notebook.uri.toString());
      assert.ok(ours, `the notebook is listed among ${roots.map((node) => node.label ?? node.text).join(', ')}`);
      // The active notebook comes first.
      assert.strictEqual(roots[0], ours);
      const frames: any[] = await api.frames.getChildren(ours);
      return new Map(frames.map((node) => [node.frame.name, node]));
    };
    let frames = await framesOf();
    assert.deepStrictEqual([...frames.keys()], ['df', 'labels', 'totals']);
    const totals = frames.get('totals');
    assert.match(String(api.frames.getTreeItem(totals).description), /^pandas · 20 × 2 · ≈\d+ (B|KB)$/);
    assert.match(String(api.frames.getTreeItem(frames.get('labels')).description), /^Arrow · 3 × 1 · ≈\d+ B$/);
    const columns: any[] = await api.frames.getChildren(totals);
    assert.deepStrictEqual(
      columns.map((node) => [node.column.name, api.frames.getTreeItem(node).description]),
      [['id', 'BIGINT'], ['twice', 'BIGINT']],
    );
    await vscode.commands.executeCommand('duckexplorer.copyName', totals);
    assert.strictEqual(await vscode.env.clipboard.readText(), 'totals');

    // A click opens the summary panel on the frame.
    const { command } = api.frames.getTreeItem(totals);
    assert.strictEqual(command?.command, 'duckexplorer.showFrame');
    await vscode.commands.executeCommand(command!.command, ...(command!.arguments ?? []));
    await waitFor(() => api.summary.current?.type === 'summary' && api.summary.current.relation.name === 'totals', 30_000, 'the summary');
    const { relation, table } = api.summary.current;
    assert.deepStrictEqual([relation.kind, relation.notebook, relation.qualified], ['pandas', notebook.uri.toString(), 'totals']);
    assert.strictEqual(table.rowCount, 20);

    // "New Python cell" in the panel: pandas code, in the frame's own notebook, whichever notebook is active.
    const filter = { conditions: [{ column: 0, op: 'eq', value: '3' }] };
    const insert = (language?: string) =>
      (api.summary as any).insertFilteredCell({ type: 'insertFilteredCell', requestId: 0, resultId: table.id, filter, language });
    await insert('python');
    const cellWith = (text: string) => () => notebook.getCells().find((cell) => cell.document.getText() === text);
    const python = cellWith('totals_filtered = totals[totals["id"] == 3]\ntotals_filtered');
    await waitFor(() => python()?.executionSummary?.success !== undefined, 30_000, 'the Python cell to run');
    assert.strictEqual(python()!.document.languageId, 'python');
    assert.strictEqual(python()!.executionSummary?.success, true, describeFailure(python()!));
    assert.strictEqual(JSON.parse(Buffer.from(python()!.outputs[0].items[0].data).toString('utf8')).rowCount, 1);

    // "New SQL cell": the same rows, kept as totals_filtered too.
    await insert('sql');
    const filtered = cellWith('-- name: totals_filtered\nSELECT * FROM totals\nWHERE id = 3');
    await waitFor(() => filtered()?.executionSummary?.success !== undefined, 30_000, 'the filtered cell to run');
    assert.strictEqual(filtered()!.document.languageId, 'duckdb-sql');
    assert.strictEqual(filtered()!.executionSummary?.success, true, describeFailure(filtered()!));

    // Query in New Cell adds a SQL or Python cell without running it: a SQL cell would bind its rows to df.
    for (const [language, text, languageId] of [
      ['sql', 'SELECT * FROM labels', 'duckdb-sql'],
      ['python', 'labels', 'python'],
    ]) {
      const before = notebook.cellCount;
      await vscode.commands.executeCommand('duckexplorer.queryFrame', frames.get('labels'), language);
      await waitFor(() => notebook.cellCount === before + 1, 10_000, `the ${language} query cell`);
      const query = notebook.getCells().find((cell) => cell.document.getText() === text);
      assert.ok(query, `the ${language} query cell`);
      assert.strictEqual(query.document.languageId, languageId);
      assert.strictEqual(query.executionSummary?.success, undefined);
    }

    await vscode.commands.executeCommand('duckexplorer.deleteFrame', frames.get('labels'), true);
    frames = await framesOf();
    assert.deepStrictEqual([...frames.keys()], ['df', 'totals', 'totals_filtered']);
    // df is the filtered cell's result now, still Arrow until a Python cell runs.
    assert.match(String(api.frames.getTreeItem(frames.get('df')).description), /^SQL result · 1 × 2 · /);
  });

  test('Open Settings shows DuckExplorer settings', async () => {
    await vscode.commands.executeCommand('duckexplorer.openSettings');
    const settingsTab = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((tab) => tab.label === 'Settings');
    await waitFor(() => settingsTab() !== undefined, 10_000, 'the Settings editor');
    await vscode.window.tabGroups.close(settingsTab()!);
  });
});
