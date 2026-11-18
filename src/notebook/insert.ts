import * as vscode from 'vscode';
import { NOTEBOOK_TYPE } from '../kernel/protocol';
import { DUCKDB_SQL } from '../sql/language';

export async function openNotebookWith(source: string, language: string = DUCKDB_SQL): Promise<vscode.NotebookEditor> {
  const cell = new vscode.NotebookCellData(vscode.NotebookCellKind.Code, source, language);
  const document = await vscode.workspace.openNotebookDocument(NOTEBOOK_TYPE, new vscode.NotebookData([cell]));
  // The first column: the summary panel opens beside it, and must not be covered by the notebook.
  return vscode.window.showNotebookDocument(document, { viewColumn: vscode.ViewColumn.One });
}

export interface CellTarget {
  /** This notebook (opened in the first column if it isn't visible), rather than whichever DuckDB notebook is at hand. */
  notebook?: vscode.Uri;
  /** Run the cell once it is added (the default). */
  run?: boolean;
}

/**
 * Adds a SQL (or Python) cell to a DuckDB notebook and runs it: the active notebook, else one that is
 * visible (beside the summary panel, say), else a new one; or the notebook `target` names.
 */
export async function runInNotebook(source: string, language: string = DUCKDB_SQL, target: CellTarget = {}): Promise<void> {
  const wanted = target.notebook?.toString();
  const isTarget = (editor: vscode.NotebookEditor | undefined) =>
    wanted ? editor?.notebook.uri.toString() === wanted : editor?.notebook.notebookType === NOTEBOOK_TYPE;
  let active = vscode.window.activeNotebookEditor;
  let editor = isTarget(active) ? active : vscode.window.visibleNotebookEditors.find(isTarget);
  if (!editor && target.notebook) {
    const document =
      vscode.workspace.notebookDocuments.find((d) => d.uri.toString() === wanted) ?? (await vscode.workspace.openNotebookDocument(target.notebook));
    editor = active = await vscode.window.showNotebookDocument(document, { viewColumn: vscode.ViewColumn.One });
  }
  let index: number;
  if (editor) {
    index = editor.selection.isEmpty ? editor.notebook.cellCount : editor.selection.end;
    const edit = new vscode.WorkspaceEdit();
    edit.set(editor.notebook.uri, [
      vscode.NotebookEdit.insertCells(index, [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, source, language)]),
    ]);
    await vscode.workspace.applyEdit(edit);
    if (editor !== active) {
      editor = await vscode.window.showNotebookDocument(editor.notebook, { viewColumn: editor.viewColumn });
    }
  } else {
    editor = await openNotebookWith(source, language);
    index = 0;
  }
  const range = new vscode.NotebookRange(index, index + 1);
  editor.selection = range;
  editor.revealRange(range, vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
  if (target.run === false) {
    return;
  }
  await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: index, end: index + 1 }], document: editor.notebook.uri });
}
