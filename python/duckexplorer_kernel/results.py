"""Result store: keeps recent query results as Arrow tables and serves them page by page."""

from __future__ import annotations

import secrets
import threading
from collections import OrderedDict
from dataclasses import dataclass, field

import duckdb
import pyarrow as pa

from . import chart, export, filters
from . import profile as column_profile
from .session import Session, quote_ident

# Results kept, at most; ResultStore.max_bytes bounds them by size as well.
MAX_RESULTS = 20
# Live previews, kept apart so that they don't push results out: the one shown, and the one before.
MAX_PREVIEWS = 2
# Sorted/filtered views and filtered profiles kept per result; the grid only shows one at a time.
MAX_VIEWS = 3
MAX_PROFILES = 2
# The name an exported view is scanned by, on the side cursor.
_EXPORT_VIEW = "__dx_export"

SortKey = tuple[int, bool]  # (column, descending)


class ResultExpired(Exception):
    """The requested result was evicted or belongs to a previous kernel process."""


@dataclass
class StoredResult:
    id: str
    table: pa.Table  # original column names (may contain duplicates)
    scan: pa.Table  # same data with unique positional names, safe for DuckDB scans
    columns: list[dict]
    # filter key ('' = every row) -> Column Explorer statistics.
    profiles: OrderedDict[str, dict] = field(default_factory=OrderedDict)
    # (filter key, sort) -> row numbers of that view, in display order.
    views: OrderedDict[tuple[str, SortKey | None], pa.ChunkedArray] = field(default_factory=OrderedDict)
    # A table summary's sample of a large relation: the relation's SQL name, so exports read every row.
    sample_of: str | None = None
    # The query returned more rows than were kept: the result was cut off at the memory limit.
    truncated: bool = False
    # Memory the rows take (Arrow's count), for eviction by size.
    nbytes: int = 0

    @property
    def row_count(self) -> int:
        return self.table.num_rows


class ResultStore:
    def __init__(self, session: Session, capacity: int = MAX_RESULTS) -> None:
        self._session = session
        self._capacity = capacity
        # Memory, in bytes, the stored results may take together (0: no limit). Live previews are exempt.
        self.max_bytes = 0
        self._results: OrderedDict[str, StoredResult] = OrderedDict()
        self._previews: OrderedDict[str, StoredResult] = OrderedDict()
        self._lock = threading.Lock()
        # Ids are unique per kernel process, so a restarted kernel can't serve another run's rows.
        self._prefix = secrets.token_hex(3)
        self._next_id = 1

    def add(
        self, table: pa.Table, types: list[str] | None = None, preview: bool = False, truncated: bool = False
    ) -> StoredResult:
        scan = table.rename_columns([f"c{i}" for i in range(table.num_columns)])
        if types is None:
            with self._session.side_lock:
                types = [str(t) for t in self._session.side.from_arrow(scan.slice(0, 0)).types]
        columns = [{"name": name, "type": str(t)} for name, t in zip(table.column_names, types)]
        with self._lock:
            result_id = f"{self._prefix}-{self._next_id}"
            self._next_id += 1
            stored = StoredResult(result_id, table, scan, columns, truncated=truncated, nbytes=table.nbytes)
            if preview:
                self._previews[result_id] = stored
                while len(self._previews) > MAX_PREVIEWS:
                    self._previews.popitem(last=False)
                return stored
            results = self._results
            results[result_id] = stored
            held = sum(result.nbytes for result in results.values())
            # Oldest first, and never the newest: it is the one about to be shown.
            while len(results) > self._capacity or (
                self.max_bytes > 0 and len(results) > 1 and held > self.max_bytes
            ):
                _, evicted = results.popitem(last=False)
                held -= evicted.nbytes
        return stored

    def make_room(self, incoming: int) -> None:
        """Drops the oldest results until those kept and a result being read (`incoming` bytes so far)
        fit the limit together. Called as the rows arrive, so that the kernel never holds the old
        results and a new one at once; add() alone would only evict once the new one was read."""
        if self.max_bytes <= 0:
            return
        with self._lock:
            results = self._results
            held = sum(result.nbytes for result in results.values())
            while results and held + incoming > self.max_bytes:
                _, evicted = results.popitem(last=False)
                held -= evicted.nbytes

    def memory(self) -> dict:
        """What the kept results take, for the memory indicator (live previews are left out: 101 rows each)."""
        with self._lock:
            sizes = [result.nbytes for result in self._results.values()]
        return {"bytes": sum(sizes), "count": len(sizes), "largestBytes": max(sizes, default=0), "limitBytes": self.max_bytes}

    def clear(self) -> int:
        """Drops every kept result (live previews too); their grids then say to run the cell again.
        Returns how many were dropped."""
        with self._lock:
            dropped = len(self._results) + len(self._previews)
            self._results.clear()
            self._previews.clear()
        return dropped

    def get(self, result_id: str) -> StoredResult:
        with self._lock:
            stored = self._results.get(result_id) or self._previews.get(result_id)
        if stored is None:
            raise ResultExpired(result_id)
        return stored

    def page(
        self,
        result_id: str,
        offset: int,
        limit: int,
        sort: dict | None = None,
        filter_spec: dict | None = None,
    ) -> tuple[list[list[str | None]], int]:
        """Rows [offset, offset+limit) of a view, rendered by DuckDB's own VARCHAR casts (as the CLI
        shows them), and the number of rows in the view.

        `sort` ({"column": index, "descending": bool}) and `filter_spec` (see filters.py) select the
        view; without them the rows are the result's own, in query order.
        """
        stored = self.get(result_id)
        offset = max(0, int(offset))
        limit = max(0, int(limit))
        if not stored.columns:
            return [], stored.row_count
        spec = filters.normalize(filter_spec)
        with self._session.side_lock:
            rows = self._view(stored, sort_key_of(sort, stored), spec)
            count = stored.row_count if rows is None else len(rows)
            if offset >= count or limit == 0:
                return [], count
            if rows is None:
                page = stored.scan.slice(offset, limit)
            else:
                page = stored.scan.take(rows.slice(offset, limit))
            values = self._session.side.from_arrow(page).project("COLUMNS(*)::VARCHAR").fetchall()
        return [list(row) for row in values], count

    def profile(self, result_id: str, filter_spec: dict | None = None) -> dict:
        """Column Explorer statistics of the rows a filter keeps, computed on first request and cached."""
        stored = self.get(result_id)
        spec = filters.normalize(filter_spec)
        key = filters.cache_key(spec)
        with self._session.side_lock:
            cached = stored.profiles.get(key)
            if cached is None:
                rows = self._matching_rows(stored, spec)
                scan = stored.scan if rows is None else stored.scan.take(rows)
                cached = column_profile.profile(self._session.side, scan, stored.columns)
                stored.profiles[key] = cached
                while len(stored.profiles) > MAX_PROFILES:
                    stored.profiles.popitem(last=False)
            else:
                stored.profiles.move_to_end(key)
        return cached

    def chart(self, result_id: str, request: dict | None, filter_spec: dict | None = None) -> dict:
        """The Chart view of the rows a filter keeps (see chart.py)."""
        stored = self.get(result_id)
        spec = filters.normalize(filter_spec)
        with self._session.side_lock:
            rows = self._matching_rows(stored, spec)
            scan = stored.scan if rows is None else stored.scan.take(rows)
            return chart.chart_spec(self._session.side, scan, stored.columns, request)

    def chart_code(self, result_id: str, code: str, request: dict, filter_spec: dict | None, library: str) -> str:
        """Python that draws the chart over the query `code` made the result with (its last statement),
        filtered like the grid."""
        stored = self.get(result_id)
        spec = filters.normalize(filter_spec)
        source = chart.source_query(code)
        with self._session.side_lock:
            side = self._session.side
            rows = self._matching_rows(stored, spec)
            scan = stored.scan if rows is None else stored.scan.take(rows)
            where = filters.to_sql(spec, stored.columns, side)
            return chart.chart_code(side, scan, stored.columns, request, source, where, library)

    def filter_sql(self, result_id: str, filter_spec: dict | None) -> str:
        """The filter as one SQL condition over the result's column names (see filters.to_sql)."""
        stored = self.get(result_id)
        spec = filters.normalize(filter_spec)
        with self._session.side_lock:
            return filters.to_sql(spec, stored.columns, self._session.side)

    def filtered_query(self, result_id: str, code: str, filter_spec: dict | None, sort: dict | None) -> str:
        """The SQL cell `code` that made the result, rewritten to return the grid's filtered, sorted view."""
        stored = self.get(result_id)
        spec = filters.normalize(filter_spec)
        with self._session.side_lock:
            where = filters.to_sql(spec, stored.columns, self._session.side)
            sort_key = sort_key_of(sort, stored)
            order_by = "" if sort_key is None else filters.order_sql(sort_key, stored.columns, self._session.side)
        return filters.filtered_query(code, where, order_by)

    def export(
        self,
        result_id: str,
        path: str,
        file_format: str,
        filter_spec: dict | None = None,
        sort: dict | None = None,
    ) -> tuple[int, bool]:
        """Writes a view (the grid's filter and sort) to a file, as the grid shows it; returns the number of
        rows, and whether the result was cut off so the file lacks some of the query's rows. A table
        summary's sample exports every row of its relation, filtered and sorted in SQL."""
        stored = self.get(result_id)
        spec = filters.normalize(filter_spec)
        if not stored.columns:
            raise export.ExportFailed("The result has no columns to export.")
        with self._session.side_lock:
            side = self._session.side
            sort_key = sort_key_of(sort, stored)
            if stored.sample_of is not None:
                export.check_format(file_format)
                query = f"SELECT * FROM {stored.sample_of}"
                where = filters.to_sql(spec, stored.columns, side)
                if where:
                    query += f" WHERE {where}"
                if sort_key is not None:
                    query += f" ORDER BY {filters.order_sql(sort_key, stored.columns, side)}"
                return export.copy(side, query, path, file_format), False
            rows = self._view(stored, sort_key, spec)
            export.check_format(file_format, stored.row_count if rows is None else len(rows))
            # Taken in display order, which COPY keeps (DuckDB preserves the insertion order of a scan).
            data = stored.scan if rows is None else stored.scan.take(rows)
            names = ", ".join(f"c{i} AS {quote_ident(c['name'])}" for i, c in enumerate(stored.columns))
            side.register(_EXPORT_VIEW, data)
            try:
                return export.copy(side, f"SELECT {names} FROM {_EXPORT_VIEW}", path, file_format), stored.truncated
            finally:
                side.unregister(_EXPORT_VIEW)

    def describe(self, stored: StoredResult, page_size: int, **extra) -> dict:
        """The table payload sent to the notebook renderer: metadata plus the first page."""
        described = {
            "id": stored.id,
            "columns": stored.columns,
            "rowCount": stored.row_count,
            "rows": self.page(stored.id, 0, page_size)[0],
            "pageSize": page_size,
            **extra,
        }
        if stored.truncated:
            # The grid tells this from a live preview's `truncated` by the limit beside it.
            described["truncated"] = True
            described["memoryLimitMb"] = _megabytes(self.max_bytes // 2)
        return described

    # -- views (call with the side lock held) -------------------------------------------

    def _view(self, stored: StoredResult, sort: SortKey | None, spec: dict | None) -> pa.ChunkedArray | None:
        """Row numbers of a sorted and/or filtered view; None for the result as it is."""
        if sort is None and spec is None:
            return None
        key = (filters.cache_key(spec), sort)
        rows = stored.views.get(key)
        if rows is None:
            rows = self._compute_view(stored, sort, spec)
            stored.views[key] = rows
            while len(stored.views) > MAX_VIEWS:
                stored.views.popitem(last=False)
        else:
            stored.views.move_to_end(key)
        return rows

    def _matching_rows(self, stored: StoredResult, spec: dict | None) -> pa.ChunkedArray | None:
        """The rows a filter keeps, in any order (reuses a sorted view with the same filter)."""
        if spec is None:
            return None
        key = filters.cache_key(spec)
        for (filter_key, _), rows in stored.views.items():
            if filter_key == key:
                return rows
        return self._view(stored, None, spec)

    def _compute_view(self, stored: StoredResult, sort: SortKey | None, spec: dict | None) -> pa.ChunkedArray:
        """Sorts with DuckDB's ordering: NULLs last, ties (and unsorted views) in the query's order."""
        side = self._session.side
        row_numbers = side.sql(f"SELECT range FROM range({stored.row_count})").to_arrow_table().column(0)
        rel = side.from_arrow(stored.scan.append_column("__dx_row", row_numbers))
        sort_by = None if sort is None else f"c{sort[0]}"
        try:
            if spec and spec["conditions"]:
                predicates = [filters.condition_sql(c, stored.columns) for c in spec["conditions"]]
                rel = rel.filter(" AND ".join(f"({p})" for p in predicates))
            if spec and spec["where"]:
                # The WHERE text sees the result's own column names. Internal columns come first, so
                # they win over a user column of the same name.
                internal = ['"__dx_row"'] + ([] if sort_by is None else [f'{sort_by} AS "__dx_sort"'])
                named = [f"c{i} AS {quote_ident(c['name'])}" for i, c in enumerate(stored.columns)]
                rel = rel.project(", ".join(internal + named)).filter(spec["where"])
                sort_by = None if sort_by is None else '"__dx_sort"'
            order = '"__dx_row"'
            if sort is not None:
                order = f"{sort_by} {'DESC' if sort[1] else 'ASC'} NULLS LAST, {order}"
            return rel.order(order).project('"__dx_row"').to_arrow_table().column(0)
        except duckdb.Error as exc:
            if spec is None:
                raise
            raise filters.InvalidFilter(str(exc).strip()) from None


def _megabytes(size: int) -> float | int:
    """A size in MB as the setting states it: whole when it is, else to one decimal (half of 1 MB)."""
    mb = size / 1024**2
    return int(mb) if mb == int(mb) else round(mb, 1)


def sort_key_of(sort: dict | None, stored: StoredResult) -> SortKey | None:
    if sort is None:
        return None
    column = int(sort["column"])
    if not 0 <= column < len(stored.columns):
        raise ValueError(f"No column {column}")
    return column, bool(sort.get("descending", False))
