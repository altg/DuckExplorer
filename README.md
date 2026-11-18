# DuckExplorer

A DuckDB UI-style analysis workspace inside VS Code. Attach DuckDB databases, browse their
schemas, run SQL in notebooks, scroll through large results, and chart them, from the grid or with
Python (Plotly, Altair or Matplotlib) in the same notebook.

## Features

- **Databases view** (activity bar → DuckExplorer): attach `.duckdb` files (read-write,
  read-only, or create new) and browse database → schema → table/view → column. Attached files
  are re-attached when the kernel restarts. The first attached file becomes the default database,
  like opening it with the DuckDB CLI.
- **DuckDB notebooks** (`*.duckbook`): SQL and Python cells in one shared session.
  - SQL results appear in a virtualized grid that loads pages from the kernel as you scroll
    (hundreds of thousands of rows are fine). Click a cell, then use the arrow keys or Ctrl+C.
    Drag a header edge to resize a column. Click a header to sort by that column (ascending,
    descending, then back to the query's order); DuckDB sorts the whole result in the kernel.
    A result larger than its share of `duckexplorer.maxResultMemory` is cut off at it, and the grid
    says so. The kernel's item in the status bar shows how much memory it uses; its tooltip splits
    that into query results and DuckDB's buffers and has **Free result memory**, which drops the
    kept results.
  - **Filtering**: right-click a cell to keep or exclude its value (or, for numbers and dates,
    keep values ≥ or ≤ it); right-click a header for NULL filters and sorting. The **Filter**
    button under a result opens a `WHERE` box for any SQL condition on the result's columns
    (`amount > 100 AND status = 'open'`, Enter to apply, Shift+Enter for a new line). Filters
    show as removable chips and combine with each other and with the sort; the footer counts
    the matching rows.
  - **Edit as SQL** turns the chips into the same condition in the `WHERE` box
    (`status = 'shipped' AND order_date BETWEEN '2024-01-01' AND '2024-01-19'`), so you can
    change it in ways chips can't (`OR`, `IN`, `ILIKE`). **New cell** adds a SQL cell below with
    the cell's query wrapped in that filter and the grid's sort, and runs it, so the filtered
    result is kept with the notebook.
  - **Column Explorer**: the **Columns** button under a result shows every column's distribution
    (a histogram for numbers and dates, the most frequent values otherwise), its NULL share,
    distinct count, and min/max/mean, for the rows the filter keeps. Click a histogram bar or a
    value to filter to it (bars re-bin, so you can drill in), or elsewhere on a column's line to
    jump to that column in the rows.
  - **Chart**: the **Chart** button under a result charts it: bars, lines, areas or a scatter. It
    opens on a chart picked from the columns (a line over a date column, bars per category, colored by
    a column with a few values), and the controls change the type, the X column (and, for dates, the
    time unit it's grouped by), the Y column and how it's aggregated (sum, average, median, min, max,
    each value, or a count of rows), and the color. DuckDB aggregates the rows the filter keeps, so a
    chart of millions of rows draws a few hundred values; a bar chart shows the 100 largest
    categories, a scatter samples 5,000 rows, and the chart says when it does. **New cell** keeps the
    chart: it adds a Python cell that draws it with Altair (with Plotly when Altair isn't installed)
    from the cell's query, filtered like the grid, and runs it.
  - **Export**: the **Export** button under a result saves its rows to a CSV, Parquet or Excel
    (`.xlsx`) file, filtered and sorted as the grid shows them. Choose the format, then the file (the
    dialog opens in the notebook's folder, and a cell's `-- name:` names the file); a notification
    says how many rows were written, with **Reveal** and **Open**. Excel files are
    written by DuckDB's `excel` extension, which is installed the first time (that needs an internet
    connection), and a sheet holds at most 1,048,575 rows. Results from before a kernel restart have
    to be run again first.
  - **SQL completions**: table and view names after `FROM` and `JOIN` (from every attached
    database, plus the notebook's DataFrames), the columns of the tables the query reads (`o.`
    lists the columns of the table aliased `o`, and CTEs and subqueries count too), struct
    fields, DuckDB's functions, types after `::`, and file names in `FROM '…'` or
    `read_parquet('…')`, relative to the notebook's folder. Typing a function's arguments shows
    its parameters, and `read_csv('…', ` lists its named options. Keywords follow the cell's case.
  - Every SQL result is available in Python as a pandas DataFrame named `df`. Start a SQL cell
    with `-- name: sales` to also keep it as `sales`.
  - SQL cells can query DataFrames created in Python cells by name.
  - Python helpers: `con` (the DuckDB connection), `sql("…")` → DataFrame, `display(obj)`.
  - Output shows while a cell runs: printed lines, `display()`, `plt.show()` and `fig.show()` appear
    as they happen (a loop of prints a few times a second), not only when the cell is done. A cell's
    printed text is kept up to 1,000,000 characters; a line says where it stops.
  - Charts: Plotly figures render interactively; Altair charts (and anything else that displays as
    Vega-Lite) render with Vega-Lite, including `chart.show()`; Matplotlib/Seaborn figures render as
    PNGs (`plt.show()` or the end of the cell). Plotly and Altair follow the VS Code light/dark theme.
  - A DataFrame or DuckDB relation as the last expression of a Python cell renders as a grid.
  - Relative paths (`ATTACH 'x.duckdb'`, `read_csv('data.csv')`) resolve against the notebook's
    folder. Stop runs with the notebook's Interrupt button.
- **Table summary**: click a table or view in the Databases view (the arrow still lists its
  columns) to open its summary beside the notebook: the Column Explorer for the whole relation,
  its rows and Chart view, and the same sorting and filters as under a notebook cell. **New cell**
  there writes `SELECT * FROM <table> WHERE …` (or the chart's Python) into the notebook, and
  **Export** saves the rows to a file. Tables
  over 1,000,000 rows are summarized from a random sample, which the panel says; Export still saves
  every row that matches the filter. **Refresh** reads the rows again. **Export…** on a table or view
  in the Databases view saves all of it.
- **DataFrames view** (below Databases): the DataFrames in each open notebook's Python, the active
  notebook first: `df` and the `-- name:` results of SQL cells, and the pandas and polars
  DataFrames, Arrow tables and DuckDB relations that Python cells make, which SQL cells can query by
  name. Each shows its rows × columns and about how much memory it holds (pandas' size leaves out
  the strings its columns point to; a relation is a query, so it holds no rows), and lists its
  columns with the types SQL sees. A SQL result reads **SQL result** until a Python cell runs and
  makes it a pandas DataFrame. It is listed again after each cell, even while a cell runs. Click a
  frame to open it in the summary panel: its rows, Column Explorer, Chart, filters and **Export**.
  With a filter, the filter bar writes the rows into the frame's notebook, kept as
  `<name>_filtered`: **New SQL cell** (`SELECT * FROM <name> WHERE …`) or **New Python cell**. For a
  pandas DataFrame (and a SQL result, which is one by then) the Python is pandas code,
  `sales[(sales["region"] == "n") & (sales["amount"] >= 100)].sort_values(…)`, which keeps the rows
  the grid shows. Where pandas compares differently (the SQL of the WHERE box, durations and other
  types), DuckDB filters the frame from Python, `con.sql("""SELECT * FROM sales WHERE …""").df()`, and a
  comment says why; polars DataFrames and Arrow tables come back as their own kind, and a relation
  uses its own `.filter()` and `.order()`. A pandas index shows as leading columns: the Python resets
  it when the filter uses it, and SQL, which can't see it, says to use Python. **Query in New Cell…**
  on a frame asks for a SQL cell (`SELECT * FROM <name>`) or a Python cell (`<name>`), offering the
  kind you picked last first, and adds it to the frame's notebook without running it (a SQL cell
  would rebind `df`); **Delete** removes the frame from the notebook's Python to give its memory back.
- **Preview Table** from the tree adds and runs `SELECT * … LIMIT 100` in the active notebook.
- **Show SQL** on a view in the Databases view opens its definition in a read-only SQL editor. DuckDB
  keeps a view's SQL rewritten in its own words (`count_star()`, `~~` for `LIKE`), on one line,
  without the comments it was written with; DuckExplorer lays it out again, a clause per line, with
  long select lists an item per line and CTEs and subqueries indented.
- **Dropped files**: drag files from the Explorer (or your file manager) onto the Databases view, or
  right-click them in the Explorer and choose **Open in DuckExplorer**. A `.duckdb`, `.ddb` or `.db`
  file is attached read-write, as with **Add Database**. A `.csv`, `.tsv`, `.parquet`, `.json`,
  `.jsonl`, `.ndjson` or `.xlsx` file (text formats may be `.gz` or `.zst` compressed) is listed
  under **files**, an in-memory database with a view of each file named after it, so
  `SELECT * FROM files.sales` reads `sales.csv`, and its summary opens. The views read the file
  again for each query, so they see it change. Opened files are opened again when the kernel
  restarts, until you close them (✕ on the view). Hold **Shift** while dropping files into a SQL
  cell or a `.sql` file (VS Code opens them otherwise) to write SQL that reads them by path instead:
  `SELECT * FROM 'data/sales.csv';` (or `ATTACH 'shop.duckdb';`) on an empty line, the quoted path
  elsewhere, such as after `FROM` or in `read_csv(`, relative to the notebook's or file's folder.
  The menu that appears after the drop switches between the two.
- **.sql files**: **Ctrl+Enter** (or **Run** above a statement) runs the statement at the cursor,
  or the selected statements; **Ctrl+Shift+Enter** (or the Run button in the editor title, or
  **Run File** on a `.sql` file in the Explorer) runs the whole file, stopping at the first error.
  The last statement's rows show in the **DuckDB Results** view in the bottom panel, with the same
  grid as a notebook cell (sorting, filters, Column Explorer, Chart, and Export, into the file's
  folder); its **Insert query** writes the filtered, sorted query below the statement and runs it, and
  the Chart view's **New cell** adds the chart's Python to a notebook. Statements
  without rows say what they did (`3 rows inserted`). An error is underlined where DuckDB says it
  is. Files share the session
  with notebooks, so a temporary table made in one is visible in the other, and relative paths
  resolve against the file's folder. Completions work as in notebook cells once the kernel is
  running (a `.sql` file alone doesn't start it). Turn all of this off with `duckexplorer.sqlFiles`.
- **DuckDB SQL language**: notebook SQL cells, and the editors DuckExplorer opens (a history entry,
  a view's SQL, a query copied to change), are **DuckDB SQL** (`duckdb-sql`), highlighted like SQL,
  rather than VS Code's generic SQL (`sql`), which other extensions check as their own dialect: the
  SQL Server extension (`ms-mssql.mssql`) reports valid DuckDB such as `LIMIT 100` as
  `Incorrect syntax near '100'`. Notebooks still keep their SQL cells as `sql` in the `.duckbook`
  file, so older versions open them. `.sql` files stay `sql`, for the other tools you use on them;
  if the SQL Server extension's errors get in the way there, either turn its checking off for the
  workspace, `"mssql.intelliSense.enableErrorChecking": false`, or make `.sql` files DuckDB SQL,
  `"files.associations": { "*.sql": "duckdb-sql" }`, which DuckExplorer runs and completes the same.
- **Live preview**, like DuckDB's Instant SQL: turn it on with the eye button in a `.sql` editor's
  title bar or the notebook's toolbar, the **Live Preview** item in the status bar, or
  `duckexplorer.livePreview`. Then the query at the cursor runs as you write it (once typing pauses),
  and **DuckDB Results** shows its first 100 rows, with the grid's sorting, filters, Column Explorer
  and Chart view. **CTE inspection**: with the cursor in one of a `WITH` query's CTEs, it shows that
  CTE's rows (the CTEs before it, then `SELECT * FROM` it); the chips above the grid move the cursor
  to the query or another CTE. While the query is half written, DuckDB's error shows above the last
  rows, dimmed. Only queries run (`SELECT`, `FROM`, `WITH`, `VALUES`, `DESCRIBE`…): an `INSERT`,
  `CREATE` or `COPY` doesn't, nor a query that calls `nextval` or `setseed`. A preview stops after 5
  seconds and as soon as a cell or statement is run, and waits while one runs. Previews don't go
  into the query history or `df`, and don't push a cell's result out of the kernel. The setting
  holds in every workspace, so in a `.sql` file (which may not be DuckDB's) the preview runs only
  while the kernel is running; turning it on from a `.sql` editor starts the kernel.
- **Write SQL from a Description**: write what you want as a comment, such as
  `-- customers who bought books and toys`, and a language model that VS Code provides, such as
  GitHub Copilot's, writes the DuckDB SQL below it. Run a SQL cell that holds only the comment (the
  query then runs too, when it is a query DuckDB accepts), click **Write SQL** above a comment at the
  end of a cell or `.sql` file, or use **Write SQL** in the notebook's toolbar or the editor's context
  menu (which ask for the description, offering a comment on the cursor's line). The SQL runs as a
  live preview in **DuckDB Results**; when DuckDB rejects it, the model is asked once more with
  DuckDB's error. The model is
  given the request, the SQL around the cursor, and the names and types of the tables, views, columns
  and DataFrames the kernel knows (with their comments), but no rows. With several models, the first
  one you pick is kept in `duckexplorer.languageModel`.
- **Query History** (in the DuckExplorer view, below Databases): every query run in a notebook SQL
  cell or a `.sql` file, by day, newest first, with when it ran, how many rows it returned (or what
  it did, or its error) and how long it took. Hover over one to read all of it. Click it to open it
  in a read-only editor, where **Run** (or Ctrl+Enter) runs it again, in the folder it first ran in,
  so relative paths still work. **Run Again** does that in one click; **Open in Editor** copies it
  into a new editor to change; **Run in Notebook** adds it to the active notebook and runs it; **Go
  to Source** selects it in its cell or file (where it is now, if the file changed); Delete removes
  it (or a day's queries, after asking). **Search** in the view's title bar searches every query. The
  history is kept per workspace, 500 queries by default (`duckexplorer.historySize`). Queries that
  create secrets or set credentials (`CREATE SECRET`, `SET s3_secret_access_key = …`, a `password=`
  or `token=` in a connection string, `user:password@` or a SAS `sig=` in a URL) are not kept.

## Requirements

- VS Code 1.100+
- Python 3.10+ with `duckdb` 1.x or 2.x and `pyarrow` (required), and `pandas`, `matplotlib`,
  `plotly`, `altair` (optional, for DataFrames and charts; the Chart view's New cell needs Altair or
  Plotly):

  ```bash
  python -m pip install "duckdb<3" pyarrow pandas matplotlib plotly altair
  ```

  DuckDB 2.0 needs Python 3.11 or later; with Python 3.10, pip installs duckdb 1.x. DuckDB 2.0
  changed the Python API the kernel uses, and a later major version may too, so with duckdb 3.0 or
  later the kernel doesn't start and says so.

  The kernel uses the `duckexplorer.pythonPath` setting, else the interpreter selected in the
  Python extension, else `python` on PATH. If a package is missing, or duckdb is newer than the
  kernel supports, DuckExplorer offers to install a supported version.

## Run it from source

```bash
npm install
npm run compile
python samples/make_sample_db.py
```

Then press **F5** ("Run DuckExplorer") to open an Extension Development Host on the `samples`
folder, open `demo.duckbook` and choose **Run All**, or open `demo.sql` and press Ctrl+Shift+Enter.

From a terminal, `npm run dev` builds and opens the same window without the debugger (run it
again to rebuild and reload). It passes absolute paths: `code --extensionDevelopmentPath=.`
doesn't work, because the `code` command reads a relative path from the root of the drive.

## Settings

**DuckExplorer: Open Settings** (the gear on the Databases view, or **Settings** in the kernel's
status bar tooltip) opens VS Code's Settings editor on DuckExplorer's settings, in these groups:

| Group | Setting | Default | Meaning |
| --- | --- | --- | --- |
| Kernel | `duckexplorer.pythonPath` | empty | Interpreter for the kernel (Settings Sync leaves it on each machine) |
| Results and Memory | `duckexplorer.maxResultMemory` | 1024 | MB for the results the kernel keeps for grids; one result takes at most half (0 = no limit) |
| | `duckexplorer.maxPandasRows` | 1,000,000 | Row cap when a SQL result is turned into a DataFrame (0 = never) |
| | `duckexplorer.pageSize` | 200 | Rows per page in the results grid |
| SQL Files | `duckexplorer.sqlFiles` | true | Run buttons, Ctrl+Enter and completions in `.sql` files |
| | `duckexplorer.livePreview` | false | Run the query at the cursor as you write it and show its first rows |
| Write SQL | `duckexplorer.languageModel` | empty | The model (id, family or name) that writes SQL from a description |
| Query History | `duckexplorer.historySize` | 500 | Queries kept in each workspace's Query History (0 = don't record) |

## How it works

```
VS Code extension host (TypeScript)          Python kernel (python -m duckexplorer_kernel)
 ├─ Databases tree view ──┐                   ├─ Session: duckdb.connect(':memory:') + ATTACH files
 ├─ .duckbook serializer  │  JSON lines        ├─ Result store: recent results kept as Arrow tables
 ├─ Notebook controller  ─┼─ over stdio  ────► ├─ SQL cells → first page; more pages on request
 └─ Renderer messaging  ──┘                    └─ Python cells: per-notebook namespaces, output capture
Notebook renderer (webview): results grid + Plotly and Vega-Lite (loaded on demand)
```

- One kernel process owns the DuckDB connection, so SQL and Python share one session, and
  DuckDB's one-writer file lock is never contended between them.
- A running cell's outputs are sent as `output` notifications as they are made: a new output at
  once, and text written to a stream in batches (at most every 100 ms, by a timer when the cell goes
  quiet). The extension appends them to the cell; when the cell is done, a stream that came in
  pieces becomes one item again, so the saved notebook is as if the outputs had come at once.
- Result pages are rendered with DuckDB's own `VARCHAR` casts, so values look exactly as in the
  DuckDB CLI. Page, sort, filter, column-statistics, schema, completion and table-summary
  requests run on a second cursor, so they don't wait behind a running cell.
- Results are read as a stream of Arrow batches. One result keeps rows until they take half of
  `duckexplorer.maxResultMemory`; then a query stops, and any other statement (an `INSERT …
  RETURNING`) runs to its end with the further rows dropped. The payload says `truncated`, the grid
  shows a banner, `df` prints a note and an export warns. As a new result's rows arrive, the store
  drops its oldest results so that they and the new one fit the setting together; it never drops
  the result just read, and live previews don't count. The limit counts Arrow bytes: the process
  takes more (DuckDB's buffers, Python, the allocator), which the status bar shows. Memory requests
  are answered on the kernel's reader thread, so they reply while a cell runs. A `SELECT` in a `.sql`
  file runs through `con.sql()`, because duckdb 2's `execute()` loads the whole result first;
  `execute()` only recovers the position of a compile-time error.
- A table summary loads the relation (or a reservoir sample of up to 1,000,000 rows, fewer for
  wide rows, so it fits the result limit) as a stored result,
  like a query's, so the summary panel reuses the notebook grid and Column Explorer. The panel
  is a webview that sends the grid's requests through the extension to the kernel.
- An opened data file is `CREATE VIEW files.main.<name> AS SELECT * FROM '<absolute path>'`, in an
  in-memory database the kernel attaches as `files`, so DuckDB picks the reader by the extension;
  the view's comment holds the path. The extension keeps the list of opened files in workspace state
  and opens them again, with the same names, after the attached databases when the kernel starts.
  SQL written by a drop into an editor gets the path relative to the folder the SQL runs in when the
  file is in it or in the same workspace folder, and absolute otherwise.
- A sorted or filtered grid pages through row numbers that DuckDB selected and ordered once
  (NULLs last, ties in query order); the stored result and the `df` DataFrame keep every row in
  the query's order. Value filters compare the text the grid shows, so they match exactly what
  you clicked; `≥`/`≤` compare typed values, and a histogram-bar filter reuses the expression
  that counted the bar. Column statistics are computed in a few scans when the Columns view
  opens, then cached with the result for that filter.
- Written as SQL, value filters become typed comparisons (DOUBLE values stay quoted, because
  DuckDB reads a bare `0.30000000000000004` as a DECIMAL and converts it inexactly) and bars
  become ranges. Integer and DATE bars are exact; a DOUBLE or timestamp value right on a bar's
  edge can land on the other side in SQL, and the grid says so when the row count changes.
  The new cell reruns only the cell's last statement, as a subquery.
- An export runs on the second cursor too. The kernel takes the view's rows from the stored Arrow
  table in display order (the row numbers the grid pages through) and writes them with
  `COPY (SELECT … FROM <that Arrow table>) TO 'file' (FORMAT csv | parquet | xlsx)`, so the file
  holds exactly the grid's rows, in its order, and Parquet keeps the result's types. DuckDB makes
  duplicate column names unique (`a`, `a_1`). A summary's sample exports its relation instead,
  with the filter and sort written as SQL, as for **New cell**. The `excel` extension is installed
  with `INSTALL excel` into DuckDB's own extension folder (`~/.duckdb/extensions`); when that
  fails (offline, say), the export says so and suggests CSV or Parquet. Excel sheets are checked
  against their 1,048,575-row limit before anything is written.
- The Chart view asks the kernel for a chart (any part left out is chosen from the columns' types,
  distinct counts and, for dates, which time units their values already fall on). The kernel writes
  the chart's data as one SQL query over the result's column names (`SELECT x, color, sum(y) …
  GROUP BY ALL`), runs it over the stored rows the filter keeps, and returns a Vega-Lite spec with
  the values. **New cell** runs the same plan with the cell's query as the source and the filter as
  `WHERE`, and writes it as Altair (or Plotly Express) code around `sql("""…""")`, so the cell draws
  the same values from the database. Altair charts are sent as their Vega-Lite JSON. Vega and
  Vega-Lite are bundled into a chunk that loads with the first chart, and run with Vega's expression
  interpreter, so charts work under the webviews' content security policy (no `eval`).
- Completions read the cell's SQL with a tokenizer rather than a parser, so half-typed SQL
  still works. They find the query's `FROM` clause (before or after the cursor), its aliases,
  CTEs and subqueries, and look the names up in a catalog the kernel sends: the schema
  (including temporary tables, which only the main connection can see, so the kernel records
  them after each cell), the notebook's DataFrames, and `duckdb_functions()`. The catalog is
  reloaded at the next completion after a cell runs. The function list (about 900 functions) is
  sent again only when it changes (`LOAD`, `CREATE MACRO`).
- A `.sql` file is split into statements with the same tokenizer, so a `;` in a string or comment
  doesn't end one. The kernel runs them one at a time on the notebooks' connection with
  `execute()` (the relation API that SQL cells use drops the position of binder errors) and reads
  the position from the `LINE n: …` excerpt in DuckDB's message, counting wide characters as
  two columns, as DuckDB does.
- The query history is kept by the extension in VS Code's workspace state, not by the kernel, so it
  outlives kernel restarts. A notebook entry is the cell's SQL; a `.sql` entry is the statements that
  ran, as written, with what was between them. An entry opens as a read-only virtual document
  (`duckexplorer-history:`) that the `.sql` runner treats like a file, except that **Insert query**
  puts the new query in a new editor. Go to Source looks for the query's text in its file (the copy
  nearest to where it ran) or for a cell with that text.
- A live preview asks the kernel for the first rows of one query (`previewSql`). The kernel parses
  it first (`extract_statements`) and runs nothing but a single `SELECT`-type statement, as a
  relation with a limit one row longer than shown, so it can say whether there are more. It runs on
  the notebooks' connection, with the notebook's DataFrames, like a SQL cell; a timer interrupts it
  after 5 seconds. Any other request for the main connection (a cell, a newer preview) interrupts it,
  and a preview that arrives while a cell runs is turned away at once, to be asked again later. Its
  rows go into a separate slot of the result store that keeps two. CTEs are found with the SQL
  tokenizer; a CTE's preview is the statement up to that CTE, then `SELECT * FROM` it.
- Write SQL uses VS Code's Language Model API (`vscode.lm`), so it works with whichever chat models
  are installed and signed in, and asks for no API key. The prompt lists the schema from the
  completions' catalog (the default database first; past about 24,000 characters, fewer columns
  and then fewer tables, which the prompt says), and the SQL is checked by running it as a preview.
- A view's SQL comes from `duckdb_views()`; `src/sql/format.ts` lays it out with the SQL tokenizer,
  keeping every token as DuckDB wrote it.
- `.duckbook` files are JSON. Table outputs store only their first page; after reopening a file
  or restarting the kernel, run the cell again to scroll further.

Source layout: `src/kernel` (process + protocol), `src/explorer` (tree view and its drops, summary
panel), `src/notebook` (serializer, controller and its streamed outputs, grid requests, export), `src/sql` (SQL tokenizer,
cursor context, completions and parameter hints; dropped files as SQL; running `.sql` files and
their results view; the live preview and its CTEs; Write SQL; the layout of a view's SQL),
`src/history` (query history: entries, store, view),
`src/renderer` (grid, filter bar and menus, Column Explorer, Chart view, Plotly and Vega-Lite, the
pages of the summary panel and results view), `python/duckexplorer_kernel` (kernel; `chart.py` plans
the Chart view's charts), `samples` (demo database builder, notebook and `.sql` file).

## Tests

```bash
npm run test:python   # kernel: pytest
npm run test:unit     # SQL completion context, statements, CTEs, view layout, prompts, history entries, file paths: mocha, without VS Code
npm test              # VS Code integration test (downloads a test build of VS Code once)
```

The integration test opens `samples/` and needs `samples/demo.duckdb` (`python samples/make_sample_db.py`).
CI (`.github/workflows/ci.yml`) runs all three on Windows and Linux.

## Package

```bash
npm run package   # duckexplorer-<version>.vsix: a minified build, the Python kernel, README, CHANGELOG, LICENSE
```

## Roadmap

- **Milestone 2, DuckDB UI parity (done):** Column Explorer, sorting and filtering in the grid
  (with Edit as SQL and New cell), table summary on click, schema-aware SQL completions, running
  `.sql` files, query history, export (CSV/Parquet/Excel), drag-and-drop of database and data
  files, streaming cell output, Altair/Vega-Lite output, and the Chart view ("Chart this").
- **Milestone 3 (done, 0.3.0):** DuckDB 2.0 support, Instant SQL-style live preview with CTE
  inspection, a view's SQL definition from the schema tree, and text-to-SQL.
- **Milestone 4:** S3/HTTP secrets and MotherDuck; export notebooks to HTML or `.ipynb`.
