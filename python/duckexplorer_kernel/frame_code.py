"""A DataFrame's filtered, sorted view (the summary panel's grid) as a notebook cell, in Python or SQL.

Python is pandas code for a pandas DataFrame (and for a SQL cell's result, which is one by the time a
Python cell runs) when pandas can say what the grid's filter says: a value kept or left out, ≥ and ≤,
NULL or not, a histogram bar, and the sort. Otherwise (the SQL of the WHERE box, a column type pandas
compares differently) DuckDB filters the frame from Python, `con.sql(…)`, returning the frame's own
kind: pandas, polars or Arrow; a relation filters and orders itself.

A pandas frame's index shows in the grid as leading columns (see kernel._frame_to_arrow): the code
resets it when the filter or sort uses it. SQL can't see the index, so a SQL cell can't use it.
"""

from __future__ import annotations

import json
import math
import numbers
import re
from decimal import ROUND_CEILING, ROUND_FLOOR
from typing import Any

import duckdb

from . import filters
from .filters import InvalidFilter
from .profile import bin_unit, column_kind

SortKey = tuple[int, bool]

_INTEGER_TEXT = re.compile(r"-?\d+")
_DECIMAL = re.compile(r"^(?:DECIMAL|NUMERIC)\(")
_PANDAS_OPERATORS = {"eq": "==", "ne": "!=", "ge": ">=", "le": "<="}


class _NoPandas(Exception):
    """pandas can't say this part of the filter: the reason, as the cell's comment says it."""


def sql_cell(name: str, proto: Any, columns: list[dict], spec: dict | None, sort: SortKey | None, side: duckdb.DuckDBPyConnection) -> str:
    """A SQL cell selecting the view from the frame, its result kept as `<name>_filtered`. `proto` is the
    pandas frame (or one with its columns and index), None for other kinds. Call with the side lock held."""
    if proto is not None:
        labels, levels = _shown(proto, columns)
        if _uses_index(proto, levels, spec, sort, side):
            index = ", ".join(str(label) for label in labels[:levels])
            raise InvalidFilter(
                f"{name}'s index ({index}) shows as columns here, but SQL can't see a DataFrame's index: "
                "use New Python cell, or reset_index() in a Python cell first."
            )
    return "\n".join([f"-- name: {name}_filtered", *_query_lines(name, columns, spec, sort, side)])


def python_cell(
    name: str, kind: str, proto: Any, columns: list[dict], spec: dict | None, sort: SortKey | None, side: duckdb.DuckDBPyConnection
) -> str:
    """A Python cell that keeps the view as `<name>_filtered` and shows it. `proto` is the pandas frame
    (or an empty one with the columns a SQL cell's result will have) when kind is "pandas". Call with the
    side lock held."""
    target = f"{name}_filtered"
    if kind == "relation":
        where = filters.to_sql(spec, columns, side)
        order = "" if sort is None else filters.order_sql(sort, columns, side)
        code = name + (f".filter({_string(where)})" if where else "") + (f".order({_string(order)})" if order else "")
        return f"{target} = {code}\n{target}"
    reset = ""
    if kind == "pandas":
        labels, levels = _shown(proto, columns)
        if _uses_index(proto, levels, spec, sort, side):
            reset = f"{target} = {name}.reset_index()  # its index as columns, as the grid shows them\n"
        try:
            return reset + _pandas_view(target if reset else name, target, proto, labels, columns, spec, sort, side)
        except _NoPandas as no:
            comment = f"# pandas has no exact counterpart to {no}: DuckDB filters {name} instead.\n"
    else:
        comment = f"# DuckDB filters {name}, and returns {'a polars DataFrame' if kind == 'polars' else 'an Arrow table'}.\n"
    source = target if reset else name
    query = _string("\n" + "\n".join(_query_lines(source, columns, spec, sort, side)) + "\n")
    fetch = {"pandas": "df", "polars": "pl", "arrow": "to_arrow_table"}[kind]
    return f"{comment}{reset}{target} = con.sql({query}).{fetch}()\n{target}"


# -- pandas ---------------------------------------------------------------------------


def _pandas_view(
    source: str,
    target: str,
    proto: Any,
    labels: list,
    columns: list[dict],
    spec: dict | None,
    sort: SortKey | None,
    side: duckdb.DuckDBPyConnection,
) -> str:
    if spec is not None and spec["where"]:
        raise _NoPandas("the SQL in the WHERE box")
    shown = _shown_frame(proto)
    masks = [_mask(source, condition, shown, labels, columns, side) for condition in (spec or {}).get("conditions", [])]
    view = source
    if len(masks) == 1:
        view = f"{source}[{masks[0]}]"
    elif masks:
        view = f"{source}[\n    " + "\n    & ".join(f"({mask})" for mask in masks) + "\n]"
    if sort is not None:
        column, descending = sort
        label = _column_label(column, labels)
        view += f'.sort_values({label}, ascending={not descending}, na_position="last", kind="stable")'
    return f"{target} = {view}\n{target}"


def _mask(source: str, condition: dict, shown: Any, labels: list, columns: list[dict], side: duckdb.DuckDBPyConnection) -> str:
    """One condition as a boolean Series over `source`'s columns."""
    import pandas as pd

    column, op = filters._column_and_op(condition, columns)
    label = _column_label(column, labels)
    col = f"{source}[{label}]"
    if op == "null":
        return f"{col}.isna()"
    if op == "notNull":
        return f"{col}.notna()"
    dtype = shown[labels[column]].dtype
    # Nullable types (Int64, boolean, string[pyarrow]) compare to NA, which a mask can't hold.
    nullable = getattr(dtype, "na_value", None) is pd.NA
    type_name = columns[column]["type"]
    if op == "bin":
        return _bin_mask(col, condition, dtype, type_name, nullable, side)
    literal = _literal(filters._value(condition), dtype, type_name, op)
    if literal is None:
        raise _NoPandas(f"this filter on {labels[column]} ({dtype} values)")
    if nullable:
        return f"{col}.{op}({literal}).fillna({op == 'ne'})"
    # NaN, None and NaT are != every value, as SQL's IS DISTINCT FROM keeps NULLs.
    return f"{col} {_PANDAS_OPERATORS[op]} {literal}"


def _literal(text: str, dtype: Any, type_name: str, op: str) -> str | None:
    """A value as the grid shows it (DuckDB's text of it), as a Python literal pandas compares the column with."""
    import pandas as pd
    from pandas.api import types

    if types.is_bool_dtype(dtype):
        return {"true": "True", "false": "False"}.get(text) if op in ("eq", "ne") else None
    if types.is_integer_dtype(dtype):
        return str(int(text)) if _INTEGER_TEXT.fullmatch(text) else None
    if types.is_float_dtype(dtype):
        try:
            number = float(text)
        except ValueError:
            return None
        # DuckDB writes the shortest text that reads back as the same value, as repr() does.
        return repr(number) if math.isfinite(number) else None
    if types.is_datetime64_any_dtype(dtype):
        return f"pd.Timestamp({json.dumps(text)})"
    if isinstance(dtype, pd.CategoricalDtype):
        # An unordered categorical can't be compared with ≥ or ≤.
        return json.dumps(text, ensure_ascii=False) if op in ("eq", "ne") and column_kind(type_name) == "text" else None
    if (types.is_string_dtype(dtype) or types.is_object_dtype(dtype)) and type_name.upper() == "VARCHAR":
        return json.dumps(text, ensure_ascii=False)
    return None


def _bin_mask(col: str, condition: dict, dtype: Any, type_name: str, nullable: bool, side: duckdb.DuckDBPyConnection) -> str:
    """A histogram bar as a range, with the same edges as its SQL (filters._bin_as_sql)."""
    from pandas.api import types

    kind = column_kind(type_name)
    numeric = kind == "numeric" and (types.is_integer_dtype(dtype) or types.is_float_dtype(dtype)) and not _DECIMAL.match(type_name.upper())
    temporal = kind == "temporal" and types.is_datetime64_any_dtype(dtype)
    if not (numeric or temporal):
        raise _NoPandas(f"a histogram bar of {dtype} values")
    low, high, width, count, index = filters._bin(condition, type_name)
    unit = bin_unit(type_name)
    start = low if count == 1 else low + index * width
    last = count == 1 or index == count - 1
    if unit:
        end = high if last else min(start + width - unit, high)
        first, final = _python_points([start, end], type_name, kind, side, [ROUND_CEILING, ROUND_FLOOR])
        mask = f"{col} == {first}" if first == final else f"{col}.between({first}, {final})"
    else:
        end = high if last else start + width
        rounding = ROUND_FLOOR if last else ROUND_CEILING
        first, final = _python_points([start, end], type_name, kind, side, [ROUND_CEILING, rounding])
        mask = f"({col} >= {first}) & ({col} {'<=' if last else '<'} {final})"
    return f"({mask}).fillna(False)" if nullable else mask


def _python_points(values: list[float], type_name: str, kind: str, side: duckdb.DuckDBPyConnection, roundings: list[str]) -> list[str]:
    """Bar edges as Python literals: SQL's literals, unquoted numbers and pd.Timestamp texts."""
    points = []
    for literal in filters._point_literals(values, type_name, kind, side, roundings):
        text = literal[1:-1].replace("''", "'") if literal.startswith("'") else literal
        points.append(f"pd.Timestamp({json.dumps(text)})" if kind == "temporal" else text)
    return points


# -- shared ---------------------------------------------------------------------------


def _shown_frame(proto: Any) -> Any:
    """An empty frame with the columns the grid shows for `proto`: its index first, unless it is the default one."""
    import pandas as pd

    empty = proto.iloc[:0]
    if not isinstance(proto.index, pd.RangeIndex) or proto.index.name is not None:
        return empty.reset_index()
    return empty


def _shown(proto: Any, columns: list[dict]) -> tuple[list, int]:
    """The column labels the grid shows for the frame, and how many lead from its index."""
    import pandas as pd

    labels = list(_shown_frame(proto).columns)
    if [str(label) for label in labels] != [column["name"] for column in columns]:
        raise InvalidFilter("The DataFrame has changed since the panel read it: Refresh the panel first.")
    levels = 0 if isinstance(proto.index, pd.RangeIndex) and proto.index.name is None else proto.index.nlevels
    return labels, levels


def _column_label(column: int, labels: list) -> str:
    label = labels[column]
    if labels.count(label) > 1:
        raise InvalidFilter(f"The DataFrame has more than one column named {label!s}; pandas can't tell them apart.")
    code = _label_code(label)
    if code is None:
        raise _NoPandas(f"a column labelled {label!r}")
    return code


def _label_code(label: Any) -> str | None:
    """A column label as Python: a string, an integer, or a tuple of them (MultiIndex columns)."""
    if isinstance(label, str):
        return json.dumps(label, ensure_ascii=False)
    if isinstance(label, numbers.Integral) and not isinstance(label, bool):  # numpy's integers too
        return str(int(label))
    if isinstance(label, tuple):
        parts = [_label_code(part) for part in label]
        if any(part is None for part in parts):
            return None
        return "(" + ", ".join(parts) + ("," if len(parts) == 1 else "") + ")"  # type: ignore[arg-type]
    return None


def _uses_index(proto: Any, levels: int, spec: dict | None, sort: SortKey | None, side: duckdb.DuckDBPyConnection) -> bool:
    """Whether the filter or sort uses the columns the frame's index shows as. The WHERE box's SQL uses
    them when it binds to the frame only with its index reset."""
    if not levels:
        return False
    used = {int(condition.get("column", -1)) for condition in (spec or {}).get("conditions", [])}
    if sort is not None:
        used.add(sort[0])
    if any(column < levels for column in used):
        return True
    where = (spec or {}).get("where")
    if not where:
        return False
    empty = proto.iloc[:0]
    try:
        side.from_df(empty).filter(where)
        return False
    except Exception:
        pass
    try:
        side.from_df(empty.reset_index()).filter(where)
        return True
    except Exception:  # wrong either way: the cell shows DuckDB's error
        return False


def _query_lines(source: str, columns: list[dict], spec: dict | None, sort: SortKey | None, side: duckdb.DuckDBPyConnection) -> list[str]:
    lines = [f"SELECT * FROM {filters.quote_name(source, side)}"]
    where = filters.to_sql(spec, columns, side)
    if where:
        lines.append(f"WHERE {where}")
    if sort is not None:
        lines.append(f"ORDER BY {filters.order_sql(sort, columns, side)}")
    return lines


def _string(text: str) -> str:
    """Text as a Python string literal: triple-quoted over several lines, raw when it has backslashes."""
    if "\n" not in text and '"' not in text and "\\" not in text:
        return f'"{text}"'
    if '"""' not in text and not text.endswith('"') and not text.endswith("\\"):
        raw = "r" if "\\" in text else ""
        return f'{raw}"""{text}"""'
    return repr(text)
