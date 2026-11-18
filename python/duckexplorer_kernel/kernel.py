"""Kernel state shared by all notebooks: one DuckDB session, per-notebook Python namespaces."""

from __future__ import annotations

import builtins
import contextlib
import ctypes
import gc
import importlib.util
import os
import platform
import re
import sys
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator

import duckdb
import pyarrow as pa

from . import catalog, export, fetch, filters, frame_code, frames, pyexec, script
from .filters import InvalidFilter
from .results import ResultStore, StoredResult, sort_key_of
from .session import Session, quote_ident

# Larger tables and views are summarized from a random sample of this many rows (fewer when wide
# rows would pass the memory limit for a result).
SUMMARY_ROWS = 1_000_000
# Rows read to measure how wide rows are before taking more of them: a table's, a DataFrame's.
_SUMMARY_PROBE_ROWS = 1_000
_FRAME_PROBE_ROWS = 10_000

# `-- name: sales` on the first non-blank line of a SQL cell binds the result to `sales`.
_NAME_DIRECTIVE = re.compile(r"\A\s*--\s*name\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s*$", re.IGNORECASE | re.MULTILINE)
_SQL_STUB = compile("rel = con.sql(query)", "<sql>", "exec")

# Live previews: the first rows of a query, and how long one may take before it is stopped.
PREVIEW_ROWS = 100
PREVIEW_SECONDS = 5.0
# One row more than is shown says whether there are more.
_PREVIEW_STUB = compile(
    "rel = con.sql(query).limit(limit + 1)\ntable = rel.to_arrow_table()\ntypes = [str(t) for t in rel.types]",
    "<preview>",
    "exec",
)
# Queries that change something as they run (a sequence, the random seed) are not previewed.
_SIDE_EFFECTS = re.compile(r"\b(nextval|setseed)\s*\(", re.IGNORECASE)


@dataclass
class NotebookState:
    namespace: dict
    # name -> the result bound by a SQL cell; its rows become pandas when a Python cell next runs.
    pending: dict[str, StoredResult] = field(default_factory=dict)


class Kernel:
    def __init__(self) -> None:
        self.session = Session()
        self.results = ResultStore(self.session)
        self.notebooks: dict[str, NotebookState] = {}
        self.page_size = 200
        self.max_pandas_rows = 1_000_000
        # Memory for the results kept for grids, and for one of them: half, so that a new large result
        # cannot push out every other one (setting duckexplorer.maxResultMemory; 0: no limit).
        self.results.max_bytes = 1024 * 1024**2
        self.max_result_bytes = 512 * 1024**2
        # For the memory indicator, which is answered at once, beside a running cell and side requests.
        self._memory_cursor = self.session.con.cursor()
        self._memory_lock = threading.Lock()
        self._busy: str | None = None
        self._busy_lock = threading.Lock()
        # Why the running preview was stopped: "timeout", or "superseded" by other work.
        self._preview_stopped: str | None = None
        self._thread_id = threading.get_ident()
        # Sends a notification to the extension (set by the server): outputs of a running cell.
        self.notify: Callable[[str, dict], None] | None = None
        pyexec.install_hooks()

    # -- info / configuration ------------------------------------------------------

    def info(self) -> dict:
        def version_of(module: str) -> str | None:
            if importlib.util.find_spec(module) is None:
                return None
            try:
                from importlib.metadata import version

                return version(module)
            except Exception:
                return "unknown"

        return {
            "python": platform.python_version(),
            "executable": sys.executable,
            "duckdb": duckdb.__version__,
            "pyarrow": pa.__version__,
            "pandas": version_of("pandas"),
            "matplotlib": version_of("matplotlib"),
            "plotly": version_of("plotly"),
            "altair": version_of("altair"),
        }

    def configure(self, params: dict) -> None:
        if "pageSize" in params:
            self.page_size = int(params["pageSize"])
        if "maxPandasRows" in params:
            self.max_pandas_rows = int(params["maxPandasRows"])
        if "maxResultMemory" in params:
            self.results.max_bytes = max(0, int(float(params["maxResultMemory"]) * 1024**2))
            self.max_result_bytes = self.results.max_bytes // 2
        if "theme" in params:
            pyexec.plotly_theme = "plotly_dark" if params["theme"] == "dark" else "plotly"

    def memory_info(self) -> dict:
        """Memory the kernel uses, for the status bar: the process (None where it can't be read), the
        kept results against their limit, and DuckDB's own buffers against its memory_limit."""
        duckdb_bytes = duckdb_limit = None
        try:
            with self._memory_lock:
                [(duckdb_bytes, duckdb_limit)] = self._memory_cursor.execute(
                    "SELECT (SELECT sum(memory_usage_bytes) FROM duckdb_memory())::BIGINT, current_setting('memory_limit')"
                ).fetchall()
        except duckdb.Error:
            pass
        return {
            "processBytes": process_memory(),
            "results": self.results.memory(),
            "duckdbBytes": duckdb_bytes,
            "duckdbLimit": duckdb_limit,
        }

    def clear_results(self) -> dict:
        """Drops every kept result, to give their memory back; their grids say to run the cell again.
        A result bound to `df` or a `-- name:` stays in the notebook's namespace until rebound."""
        dropped = self.results.clear()
        return {"dropped": dropped}

    # -- notebooks -----------------------------------------------------------------

    def notebook(self, uri: str) -> NotebookState:
        state = self.notebooks.get(uri)
        if state is None:
            namespace: dict[str, Any] = {
                "__name__": "__main__",
                "__builtins__": builtins,
                "con": self.session.con,
                "duckdb": duckdb,
                "sql": self._sql_helper,
                "display": pyexec.display,
            }
            if importlib.util.find_spec("pandas") is not None:
                import pandas as pd

                namespace["pd"] = pd
            state = self.notebooks[uri] = NotebookState(namespace)
        return state

    def forget_notebook(self, uri: str) -> None:
        self.notebooks.pop(uri, None)

    def _sql_helper(self, query: str) -> Any:
        """sql("SELECT …") -> pandas DataFrame (None for statements without a result)."""
        rel = self._rows_of(self.session.con.sql(query), query)
        return None if rel is None else rel.df()

    def _rows_of(self, rel: duckdb.DuckDBPyRelation | None, query: str) -> duckdb.DuckDBPyRelation | None:
        """sql()'s relation, or None for a statement without rows of its own: duckdb 2 returns its report
        (a Count or Success column) where 1.x returns None."""
        if rel is None:
            return None
        shape = [(name, str(type_)) for name, type_ in zip(rel.columns, rel.types)]
        # The statement is parsed again only for a result of one column, as a report is.
        if len(shape) == 1 and script.is_report(script.statement_kind(self.session.con, query), shape):
            return None
        return rel

    # -- execution -----------------------------------------------------------------

    @contextlib.contextmanager
    def _running(self, mode: str, cwd: str | None, stream: Any = None) -> Iterator[pyexec.Capture]:
        """While a cell runs: its folder, its output capture and the busy state for interrupts.

        With `stream` (a token from the extension), outputs are sent as `output` notifications as they
        are made, rather than only in the reply.
        """
        if cwd and os.path.isdir(cwd):
            # Relative paths in SQL and Python resolve against the notebook's folder, as in Jupyter.
            os.chdir(cwd)
        emit = None
        notify = self.notify
        if stream is not None and notify is not None:
            emit = lambda update: notify("output", {"stream": stream, **update})  # noqa: E731
        capture = pyexec.Capture(self._table_output, emit)
        saved = sys.stdout, sys.stderr
        sys.stdout = pyexec.StreamWriter(capture, "stdout")
        sys.stderr = pyexec.StreamWriter(capture, "stderr")
        pyexec.current = capture
        with self._busy_lock:
            self._busy = mode
        try:
            yield capture
        finally:
            with self._busy_lock:
                self._busy = None
                # Drop an interrupt that arrived after the user code had already finished.
                ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(self._thread_id), None)
            pyexec.current = None
            sys.stdout, sys.stderr = saved
            capture.finish()  # before the reply, which says the cell is done
            with contextlib.suppress(duckdb.Error):
                self.session.refresh_current_database()

    @staticmethod
    def _reply(capture: pyexec.Capture, error: dict | None) -> dict:
        """A cell's reply: its outputs, or how many there were when they were streamed."""
        if capture.streamed:
            return {"streamed": len(capture.outputs), "error": error}
        return {"outputs": capture.outputs, "error": error}

    def interrupt(self) -> bool:
        """Called from the reader thread. Stops a running query and, for Python cells, raises KeyboardInterrupt."""
        with self._busy_lock:
            if self._busy is None:
                return False
            self.session.con.interrupt()
            if self._busy == "python":
                ctypes.pythonapi.PyThreadState_SetAsyncExc(
                    ctypes.c_ulong(self._thread_id), ctypes.py_object(KeyboardInterrupt)
                )
            return True

    def stop_preview(self, reason: str) -> None:
        """Called from other threads: stops a running preview, for other work ("superseded") or when it
        takes too long ("timeout")."""
        with self._busy_lock:
            if self._busy == "preview":
                self._preview_stopped = reason
                self.session.con.interrupt()

    def preview_sql(self, code: str, notebook: str | None = None, cwd: str | None = None, limit: int = PREVIEW_ROWS) -> dict:
        """A live preview of a query as it is written: its first `limit` rows, as a stored result that
        doesn't push a cell's result out (nor binds to `df`, nor goes into the history).

        Only a single query (SELECT, FROM, WITH, VALUES, DESCRIBE …) is run: anything else, or a query
        that changes something as it runs, is "skipped", as is a preview stopped for other work. One that
        takes longer than PREVIEW_SECONDS is stopped, with an error saying so. Runs on the main thread,
        with the notebook's DataFrames, like a SQL cell.
        """
        try:
            statements = self.session.con.extract_statements(code)
        except duckdb.Error as exc:
            return {"error": {"ename": type(exc).__name__, "evalue": str(exc)}}
        if len(statements) != 1 or statements[0].type.name != "SELECT":
            return {"skipped": "not a query"}
        if _SIDE_EFFECTS.search(code):
            return {"skipped": "side effects"}
        namespace = self.notebook(notebook).namespace if notebook else {"__builtins__": builtins}
        local_vars: dict[str, Any] = {"con": self.session.con, "query": code, "limit": max(1, int(limit))}
        self._preview_stopped = None
        with self._running("preview", cwd):
            timer = threading.Timer(PREVIEW_SECONDS, self.stop_preview, ("timeout",))
            timer.daemon = True
            started = time.perf_counter()
            timer.start()
            try:
                exec(_PREVIEW_STUB, namespace, local_vars)
                error = None
            except (KeyboardInterrupt, duckdb.InterruptException):
                error = {"ename": "KeyboardInterrupt", "evalue": "Execution interrupted"}
            except Exception as exc:
                error = {"ename": type(exc).__name__, "evalue": str(exc)}
            finally:
                timer.cancel()
            elapsed = round(_ms_since(started), 1)
        if error is not None:
            if self._preview_stopped == "timeout":
                return {"error": {"ename": "Timeout", "evalue": f"Stopped after {PREVIEW_SECONDS:g} s: run the query to see its rows."}}
            if error["ename"] == "KeyboardInterrupt":
                return {"skipped": self._preview_stopped or "interrupted"}
            return {"error": error}
        table: pa.Table = local_vars["table"]
        limit = local_vars["limit"]
        more = table.num_rows > limit
        stored = self.results.add(table.slice(0, limit), local_vars["types"], preview=True)
        described = self.results.describe(stored, self.page_size, elapsedMs=elapsed)
        if more:
            described["truncated"] = True
        return {"table": described}

    def execute_sql(self, notebook: str, code: str, cwd: str | None = None, stream: Any = None) -> dict:
        state = self.notebook(notebook)
        error = None
        with self._running("sql", cwd, stream) as capture:
            started = time.perf_counter()
            try:
                local_vars = {"con": self.session.con, "query": code}
                # Run with the notebook namespace as globals so SQL can scan its DataFrames.
                exec(_SQL_STUB, state.namespace, local_vars)
                rel = self._rows_of(local_vars["rel"], code)
                if rel is None:
                    elapsed = _ms_since(started)
                    capture.add({"type": "text", "text": f"Statement executed in {elapsed:,.0f} ms"})
                else:
                    types = [str(t) for t in rel.types]
                    # A query can stop once it has filled its share of memory; any other statement runs
                    # to its end (an INSERT ... RETURNING inserts every row), keeping only that share.
                    kind = script.statement_kind(self.session.con, code)
                    fetched = fetch.read(
                        fetch.arrow_reader(rel),
                        self.max_result_bytes,
                        stop_early=kind == "SELECT",
                        on_grow=self.results.make_room,
                    )
                    elapsed = _ms_since(started)
                    stored = self.results.add(fetched.table, types, truncated=fetched.truncated)
                    bound = self._bind_result(state, code, stored)
                    capture.add(
                        {
                            "type": "table",
                            "table": self.results.describe(
                                stored, self.page_size, elapsedMs=round(elapsed, 1), boundTo=bound
                            ),
                        }
                    )
            except KeyboardInterrupt:
                error = _interrupted()
            except duckdb.InterruptException:
                error = _interrupted()
            except Exception as exc:
                error = {"ename": type(exc).__name__, "evalue": str(exc), "traceback": ""}
        return self._reply(capture, error)

    def execute_python(self, notebook: str, code: str, cwd: str | None = None, stream: Any = None) -> dict:
        state = self.notebook(notebook)
        error = None
        with self._running("python", cwd, stream) as capture:
            try:
                self._materialize_pending(state)
                pyexec.run_cell(code, state.namespace)
            except KeyboardInterrupt:
                error = _interrupted()
            except duckdb.InterruptException:
                error = _interrupted()
            except BaseException as exc:  # includes SystemExit from exit() in a cell
                error = pyexec.format_error(exc)
            finally:
                try:
                    pyexec.flush_figures()
                except Exception as exc:
                    capture.stream("stderr", f"Could not render figure: {exc}\n")
        return self._reply(capture, error)

    def run_statements(self, statements: list[str], cwd: str | None = None) -> dict:
        """Runs the statements of a .sql file (or of the selection in one) in order on the main
        connection, stopping at the first error. The last statement's rows come back as a stored
        result, as a SQL cell's do; a statement without rows as a message ("3 rows inserted").

        An error says which statement failed and, when DuckDB says, where in it (a UTF-16 offset).
        """
        reply: dict[str, Any] = {"completed": 0}
        outcome: script.Rows | str = ""
        with self._running("sql", cwd):
            started = time.perf_counter()
            for index, statement in enumerate(statements):
                try:
                    outcome = script.run(
                        self.session.con,
                        statement,
                        rows=index == len(statements) - 1,
                        max_bytes=self.max_result_bytes,
                        on_grow=self.results.make_room,
                    )
                except (KeyboardInterrupt, duckdb.InterruptException):
                    interrupted = _interrupted()
                    reply["error"] = {**interrupted, "message": interrupted["evalue"], "statement": index}
                    break
                except Exception as exc:
                    message, position = script.locate(statement, str(exc))
                    error = {"ename": type(exc).__name__, "evalue": str(exc), "message": message, "statement": index}
                    if position is not None:
                        error["position"] = position
                    reply["error"] = error
                    break
                reply["completed"] = index + 1
            elapsed = round(_ms_since(started), 1)
        reply["elapsedMs"] = elapsed
        if "error" not in reply:
            if isinstance(outcome, script.Rows):
                stored = self.results.add(outcome.table, outcome.types, truncated=outcome.truncated)
                reply["table"] = self.results.describe(stored, self.page_size, elapsedMs=elapsed)
            else:
                reply["message"] = outcome
        return reply

    def fetch_page(
        self, result_id: str, offset: int, limit: int, sort: dict | None = None, filter_spec: dict | None = None
    ) -> dict:
        rows, count = self.results.page(result_id, offset, limit, sort, filter_spec)
        return {"rows": rows, "rowCount": count}

    def profile_result(self, result_id: str, filter_spec: dict | None = None) -> dict:
        return self.results.profile(result_id, filter_spec)

    def summarize(self, database: str, schema: str, name: str) -> dict:
        """A table or view as a stored result, for the summary panel (Column Explorer, rows, filters).

        Holds every row, or a reservoir sample when there are more than SUMMARY_ROWS or than fit the
        memory limit for a result; then the payload's `sampledFrom` is the full row count, and exports
        read the relation instead. Runs on the side cursor, beside a running cell.
        """
        qualified = ".".join(quote_ident(part) for part in (database, schema, name))
        started = time.perf_counter()
        with self.session.side_lock:
            side = self.session.side
            [(count,)] = side.execute(f"SELECT count(*) FROM {qualified}").fetchall()
            sample_rows = SUMMARY_ROWS
            if self.max_result_bytes > 0:
                # Sized by row width, so that a wide table's sample fits the limit too.
                probe = side.sql(f"SELECT * FROM {qualified} LIMIT {_SUMMARY_PROBE_ROWS}").to_arrow_table()
                row_bytes = max(1, probe.nbytes // max(1, probe.num_rows))
                sample_rows = min(SUMMARY_ROWS, max(_SUMMARY_PROBE_ROWS, self.max_result_bytes // row_bytes))
            sample = f" USING SAMPLE reservoir({sample_rows} ROWS) REPEATABLE (42)" if count > sample_rows else ""
            rel = side.sql(f"SELECT * FROM {qualified}{sample}")
            types = [str(t) for t in rel.types]
            # Rows wider than the probe's could still pass the limit.
            fetched = fetch.read(
                fetch.arrow_reader(rel), self.max_result_bytes, stop_early=True, on_grow=self.results.make_room
            )
        stored = self.results.add(fetched.table, types, truncated=fetched.truncated)
        extra: dict[str, Any] = {"elapsedMs": round(_ms_since(started), 1)}
        if sample:
            stored.sample_of = qualified
            extra["sampledFrom"] = count
        return self.results.describe(stored, self.page_size, **extra)

    def sql_catalog(self, notebook: str | None = None, functions_version: str | None = None) -> dict:
        """Names for SQL completions: the schema (with temp tables), the notebook's DataFrames, and the
        function catalog unless the caller's copy (functions_version) is still current."""
        result: dict[str, Any] = {"schema": self.session.schema(include_temp=True), "frames": []}
        state = self.notebooks.get(notebook) if notebook else None
        with self.session.side_lock:
            side = self.session.side
            if state is not None:
                result["frames"] = catalog.notebook_frames(state.namespace, side)
            if functions_version is None or functions_version != catalog.functions_version(side):
                result["functions"] = catalog.function_catalog(side)
        return result

    # -- DataFrames view ------------------------------------------------------------

    def list_frames(self, notebook: str | None = None) -> dict:
        """The DataFrames in each notebook's Python (or in one notebook's), for the DataFrames view: name,
        kind, rows, columns and about how much memory each holds. `pending` marks a SQL cell's result that
        becomes a pandas DataFrame when a Python cell next runs. Runs on the side cursor, beside a running cell.
        """
        uris = [notebook] if notebook is not None else list(self.notebooks)
        listed = []
        with self.session.side_lock:
            for uri in uris:
                state = self.notebooks.get(uri)
                if state is None:
                    continue
                found = frames.named_frames(state.namespace)
                described = []
                for name, value, kind in found[: frames.MAX_FRAMES]:
                    try:
                        info = frames.describe(name, value, kind, self.session.side)
                    except Exception:
                        continue  # changed or gone while it was read
                    bound = state.pending.get(name)
                    if bound is not None and bound.table is value:
                        info["pending"] = True
                    described.append(info)
                listed.append({"notebook": uri, "frames": described, "more": max(0, len(found) - frames.MAX_FRAMES)})
        return {"notebooks": listed}

    def frame_result(self, notebook: str, name: str) -> dict:
        """A notebook's DataFrame as a stored result, for the summary panel: its rows, Column Explorer, filters,
        charts and export. Rows past the memory limit for a result are cut off, which the grid says. Runs on the
        main thread: a relation runs on the connection that made it, and a running cell may be changing the frame.
        """
        value = self._frame(notebook, name)
        started = time.perf_counter()
        types = [str(t) for t in value.types] if isinstance(value, duckdb.DuckDBPyRelation) else None
        fetched = _as_arrow(value, self.max_result_bytes, self.results.make_room)
        if fetched is None:  # a polars version without the Arrow stream interface
            fetched = fetch.cap_table(value.to_arrow(), self.max_result_bytes)
        stored = self.results.add(fetched.table, types, truncated=fetched.truncated)
        return self.results.describe(stored, self.page_size, elapsedMs=round(_ms_since(started), 1))

    def frame_cell(
        self,
        notebook: str,
        name: str,
        result_id: str,
        language: str,
        filter_spec: dict | None = None,
        sort: dict | None = None,
    ) -> dict:
        """The summary panel's view of a DataFrame (its result, filtered and sorted) as a cell for the frame's
        notebook: "python" (pandas code where pandas can say it, else DuckDB from Python) or "sql". The cell
        keeps the view as `<name>_filtered`. Runs on the side cursor, beside a running cell: the frame is
        only inspected."""
        value = self._frame(notebook, name)
        kind = frames.kind_of(value)
        stored = self.results.get(result_id)
        spec = filters.normalize(filter_spec)
        key = sort_key_of(sort, stored)
        # A pandas frame's index shows as columns, which SQL can't see.
        indexed = value if kind == "pandas" else None
        proto = indexed
        bound = self.notebooks[notebook].pending.get(name)
        if bound is not None and bound.table is value and self.max_pandas_rows > 0 and importlib.util.find_spec("pandas"):
            # A SQL cell's result is a pandas DataFrame by the time a Python cell runs: these are its columns.
            kind, proto = "pandas", self._to_pandas(value.slice(0, 0))
        with self.session.side_lock:
            side = self.session.side
            if language == "python":
                code = frame_code.python_cell(name, kind, proto, stored.columns, spec, key, side)
            else:
                code = frame_code.sql_cell(name, indexed, stored.columns, spec, key, side)
        return {"code": code, "language": "python" if language == "python" else "sql"}

    def drop_frame(self, notebook: str, name: str) -> dict:
        """Deletes a DataFrame from a notebook's Python (Delete in the DataFrames view), to give its memory
        back once nothing else refers to it. A name rebound to something other than a frame is left alone."""
        self._frame(notebook, name)
        state = self.notebooks[notebook]
        del state.namespace[name]
        state.pending.pop(name, None)
        gc.collect()
        return {}

    def _frame(self, notebook: str, name: str) -> Any:
        state = self.notebooks.get(notebook)
        value = state.namespace.get(name) if state is not None else None
        if frames.kind_of(value) is None:
            raise frames.NotAFrame(
                f"{name} is no longer a DataFrame in the notebook's Python: it was deleted or rebound, or the kernel "
                "restarted. Run the cell that makes it again."
            )
        return value

    def chart_spec(self, result_id: str, chart: dict | None = None, filter_spec: dict | None = None) -> dict:
        return self.results.chart(result_id, chart, filter_spec)

    def chart_code(self, result_id: str, code: str, chart: dict, filter_spec: dict | None = None) -> dict:
        """The chart as a Python cell: Altair when it is installed (the Chart view draws with Vega-Lite
        too), else Plotly."""
        library = next((name for name in ("altair", "plotly") if importlib.util.find_spec(name) is not None), None)
        if library is None:
            raise InvalidFilter(
                "Keeping the chart needs Altair or Plotly in the kernel's Python: python -m pip install altair"
            )
        return {"code": self.results.chart_code(result_id, code, chart, filter_spec, library), "library": library}

    def filter_sql(self, result_id: str, filter_spec: dict | None) -> dict:
        return {"where": self.results.filter_sql(result_id, filter_spec)}

    def filtered_query(self, result_id: str, code: str, filter_spec: dict | None, sort: dict | None) -> dict:
        return {"code": self.results.filtered_query(result_id, code, filter_spec, sort)}

    def export_result(
        self, result_id: str, path: str, file_format: str, filter_spec: dict | None = None, sort: dict | None = None
    ) -> dict:
        count, truncated = self.results.export(result_id, path, file_format, filter_spec, sort)
        return {"rowCount": count, "truncated": truncated}

    def export_relation(self, database: str, schema: str, name: str, path: str, file_format: str) -> dict:
        """Every row of a table or view, written to a file (Export in the Databases view)."""
        qualified = ".".join(quote_ident(part) for part in (database, schema, name))
        with self.session.side_lock:
            return {"rowCount": export.copy(self.session.side, f"SELECT * FROM {qualified}", path, file_format)}

    # -- helpers -------------------------------------------------------------------

    def _bind_result(self, state: NotebookState, code: str, stored: StoredResult) -> list[str]:
        names = ["df"]
        match = _NAME_DIRECTIVE.match(code)
        if match:
            names.append(match.group(1))
        for name in names:
            # Bound as Arrow right away (SQL cells can scan it); pandas conversion is deferred.
            state.namespace[name] = stored.table
            state.pending[name] = stored
        return names

    def _materialize_pending(self, state: NotebookState) -> None:
        pending, state.pending = state.pending, {}
        if not pending or importlib.util.find_spec("pandas") is None:
            return
        converted: dict[int, Any] = {}
        for name, stored in pending.items():
            table = stored.table
            if state.namespace.get(name) is not table:
                continue  # user rebound the name since
            key = id(table)
            if key not in converted:
                limit = self.max_pandas_rows
                if limit <= 0:
                    continue
                capped = table.num_rows > limit
                if stored.truncated:
                    # One note: the query's own row count is unknown, so the "of N rows" below can't be said.
                    settings = (
                        "settings duckexplorer.maxResultMemory and duckexplorer.maxPandasRows"
                        if capped
                        else "setting duckexplorer.maxResultMemory"
                    )
                    print(
                        f"Note: `{name}` holds the first {min(table.num_rows, limit):,} rows: the result was cut "
                        f"off at the memory limit ({settings}).",
                        file=sys.stderr,
                    )
                elif capped:
                    print(
                        f"Note: `{name}` holds the first {limit:,} of {table.num_rows:,} rows "
                        "(setting duckexplorer.maxPandasRows).",
                        file=sys.stderr,
                    )
                if capped:
                    table = table.slice(0, limit)
                converted[key] = self._to_pandas(table)
            state.namespace[name] = converted[key]

    def _to_pandas(self, table: pa.Table) -> Any:
        """Same conversion as con.sql(...).df(): DECIMAL becomes float64, timestamps datetime64."""
        scan = table.rename_columns([f"c{i}" for i in range(table.num_columns)])  # duplicate names are allowed
        with self.session.side_lock:
            frame = self.session.side.from_arrow(scan).df()
        frame.columns = table.column_names
        return frame

    def _table_output(self, obj: Any) -> dict | None:
        """Table output for DataFrame-like values displayed from Python cells, else None."""
        types = [str(t) for t in obj.types] if isinstance(obj, duckdb.DuckDBPyRelation) else None
        fetched = _as_arrow(obj, self.max_result_bytes, self.results.make_room)
        if fetched is None:
            return None
        stored = self.results.add(fetched.table, types, truncated=fetched.truncated)
        return {"type": "table", "table": self.results.describe(stored, self.page_size)}


def _as_arrow(obj: Any, max_bytes: int, make_room: Callable[[int], None]) -> fetch.Fetched | None:
    """A displayed value's rows as Arrow, as many as fit in `max_bytes` (0: all of them). `make_room`
    is told the size of rows about to be made, so that older results can go first."""
    if isinstance(obj, pa.Table):
        return fetch.cap_table(obj, max_bytes)
    if isinstance(obj, pa.RecordBatch):
        return fetch.cap_table(pa.Table.from_batches([obj]), max_bytes)
    if isinstance(obj, duckdb.DuckDBPyRelation):
        return fetch.read(fetch.arrow_reader(obj), max_bytes, stop_early=True, on_grow=make_room)
    pd = sys.modules.get("pandas")
    if pd is not None:
        if isinstance(obj, pd.Series):
            obj = obj.to_frame()
        if isinstance(obj, pd.DataFrame):
            truncated = False
            if max_bytes > 0 and len(obj) > _FRAME_PROBE_ROWS:
                # Measured on the first rows, so that a frame that won't fit is never converted whole.
                probe = _frame_to_arrow(obj.iloc[:_FRAME_PROBE_ROWS], pd)
                row_bytes = max(1, probe.nbytes // max(1, probe.num_rows))
                limit_rows = max(1, max_bytes // row_bytes)
                if limit_rows < len(obj):
                    obj = obj.iloc[:limit_rows]
                    truncated = True
                make_room(len(obj) * row_bytes)
            capped = fetch.cap_table(_frame_to_arrow(obj, pd), max_bytes)
            return fetch.Fetched(capped.table, truncated or capped.truncated)
    if hasattr(obj, "__arrow_c_stream__") and not isinstance(obj, type):
        try:
            table = pa.table(obj)
        except Exception:
            return None
        return fetch.cap_table(table, max_bytes)
    return None


def _frame_to_arrow(frame: Any, pd: Any) -> pa.Table:
    if not isinstance(frame.index, pd.RangeIndex) or frame.index.name is not None:
        frame = frame.reset_index()
    else:
        frame = frame.copy(deep=False)  # never rename the user's own DataFrame
    frame.columns = [str(c) for c in frame.columns]
    return pa.Table.from_pandas(frame, preserve_index=False)


def process_memory() -> int | None:
    """The kernel process's resident memory in bytes (the working set on Windows), or None where
    neither the system nor psutil says."""
    try:
        if sys.platform == "win32":
            from ctypes import wintypes

            class Counters(ctypes.Structure):
                _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + [
                    (name, ctypes.c_size_t)
                    for name in (
                        "PeakWorkingSetSize",
                        "WorkingSetSize",
                        "QuotaPeakPagedPoolUsage",
                        "QuotaPagedPoolUsage",
                        "QuotaPeakNonPagedPoolUsage",
                        "QuotaNonPagedPoolUsage",
                        "PagefileUsage",
                        "PeakPagefileUsage",
                    )
                ]

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.GetCurrentProcess.restype = wintypes.HANDLE
            kernel32.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
            counters = Counters(cb=ctypes.sizeof(Counters))
            if kernel32.K32GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
                return int(counters.WorkingSetSize)
        elif os.path.exists("/proc/self/statm"):
            with open("/proc/self/statm") as statm:
                return int(statm.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")
    except (OSError, ValueError, AttributeError):
        pass
    if importlib.util.find_spec("psutil") is not None:  # macOS, and anything else
        import psutil

        return int(psutil.Process().memory_info().rss)
    return None


def _ms_since(started: float) -> float:
    return (time.perf_counter() - started) * 1000


def _interrupted() -> dict:
    return {"ename": "KeyboardInterrupt", "evalue": "Execution interrupted", "traceback": ""}
