"""The DataFrames in a notebook's Python namespace: the values SQL cells can scan by name (pandas and
polars DataFrames, Arrow tables, DuckDB relations), for the DataFrames view and SQL completions.

Called on the side thread while a cell may be running: values are only inspected, never scanned or copied.
"""

from __future__ import annotations

import sys
from typing import Any

import duckdb
import pyarrow as pa

MAX_FRAMES = 100
MAX_FRAME_COLUMNS = 500


class NotAFrame(LookupError):
    """The name is not (any more) a DataFrame in the notebook's Python."""


def kind_of(value: Any) -> str | None:
    """"pandas", "polars", "arrow" or "relation" for a value SQL can scan by name, else None. Looks at the
    type alone, and imports nothing: a module that was never imported can't have made the value."""
    try:
        if isinstance(value, duckdb.DuckDBPyRelation):
            return "relation"
        if isinstance(value, (pa.Table, pa.RecordBatch)):
            return "arrow"
        pd = sys.modules.get("pandas")
        if pd is not None and isinstance(value, pd.DataFrame):
            return "pandas"
        pl = sys.modules.get("polars")
        if pl is not None and isinstance(value, pl.DataFrame):
            return "polars"
    except Exception:  # an object whose __class__ raises
        pass
    return None


def named_frames(namespace: dict) -> list[tuple[str, Any, str]]:
    """(name, value, kind) of every frame in the namespace, by name. Names starting with _ are left out."""
    found = []
    for name, value in list(namespace.items()):
        if isinstance(name, str) and not name.startswith("_"):
            kind = kind_of(value)
            if kind is not None:
                found.append((name, value, kind))
    return sorted(found, key=lambda frame: (frame[0].lower(), frame[0]))


def columns_of(value: Any, kind: str, cur: duckdb.DuckDBPyConnection) -> list[dict]:
    """The columns, with the types DuckDB reads them as (a SQL cell's view of the frame); a polars frame's
    with polars' own types. Raises when DuckDB can't read the frame."""
    if kind == "relation":
        return _columns(value.columns, value.types)
    if kind == "arrow":
        rel = cur.from_arrow(value if isinstance(value, pa.Table) else pa.Table.from_batches([value]))
        return _columns(rel.columns, rel.types)
    if kind == "pandas":
        # DuckDB samples object columns to type them, as a SQL cell scanning the frame would.
        rel = cur.from_df(value)
        return _columns(rel.columns, rel.types)
    return [{"name": str(name), "type": str(dtype)} for name, dtype in value.schema.items()]


def describe(name: str, value: Any, kind: str, cur: duckdb.DuckDBPyConnection) -> dict:
    """What the DataFrames view shows of a frame: its kind, rows and columns, and about how much memory it
    holds (None where that can't be told cheaply: a relation's rows are only counted by running it, and a
    relation holds no rows). pandas' size leaves out what object columns point to, such as Python strings."""
    rows: int | None = None
    size: int | None = None
    if kind == "pandas":
        rows = int(value.shape[0])
        size = int(value.memory_usage(index=True, deep=False).sum())
    elif kind == "arrow":
        rows, size = int(value.num_rows), int(value.nbytes)
    elif kind == "polars":
        rows, size = int(value.height), int(value.estimated_size())
    try:
        columns = columns_of(value, kind, cur)
    except Exception:
        if kind != "pandas":
            raise
        # DuckDB can't read one of its columns (a SQL cell couldn't either): pandas' own types.
        columns = [{"name": str(name), "type": str(dtype)} for name, dtype in value.dtypes.items()]
    info: dict[str, Any] = {
        "name": name,
        "kind": kind,
        "rows": rows,
        "columnCount": len(columns),
        "bytes": size,
        "columns": columns[:MAX_FRAME_COLUMNS],
    }
    return info


def _columns(names: list[str], types: list) -> list[dict]:
    return [{"name": name, "type": str(type_)} for name, type_ in zip(names, types)]
