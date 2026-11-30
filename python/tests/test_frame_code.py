"""A DataFrame's filtered view as a cell (the summary panel's New SQL cell and New Python cell): the code,
and that running it keeps the rows the grid shows."""

import pytest

from duckexplorer_kernel.filters import InvalidFilter

pd = pytest.importorskip("pandas")

FRAMES = """
import numpy as np
sales = pd.DataFrame({
    'region': ['n', 's', 'n', None, 'e', "O'Brien \\\\d"],
    'amount': [1.5, 2.0, np.nan, 4.0, 0.30000000000000004, 7.25],
    'qty': pd.array([1, None, 3, 4, 5, 6], dtype='Int64'),
    'n': [10, 20, 30, 40, 50, 60],
    'ok': [True, False, True, True, False, True],
    'when': pd.to_datetime(['2024-01-01 00:00', '2024-02-01 12:30', '2024-03-01 00:00', None, '2024-01-15 00:00', '2024-02-20 00:00']),
    'utc': pd.to_datetime(['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05', '2024-01-06'], utc=True),
    'cat': pd.Categorical(['u', 'v', 'u', 'w', 'v', 'u']),
    'wait': pd.to_timedelta([1, 2, 3, 4, 5, 6], unit='D'),
})
by_region = sales.groupby('region').agg(total=('amount', 'sum'), count=('n', 'count'))
"""


@pytest.fixture
def nb(kernel):
    response = kernel.execute_python("nb", FRAMES)
    assert response["error"] is None, response["error"]
    return kernel


def cell(kernel, name, filter_spec, sort=None, language="python"):
    table = kernel.frame_result("nb", name)
    return table["id"], kernel.frame_cell("nb", name, table["id"], language, filter_spec, sort)


def grid_rows(kernel, result_id, filter_spec, sort=None):
    return kernel.fetch_page(result_id, 0, 1000, sort, filter_spec)["rows"]


def rows_of(kernel, name):
    """A frame's rows as the grid shows them, without the unnamed index a pandas filter keeps."""
    unnamed = f"{name}.index.nlevels == 1 and {name}.index.name is None"
    ran(kernel, f"shown_rows = {name}.reset_index(drop={unnamed}) if isinstance({name}, pd.DataFrame) else {name}")
    table = kernel.frame_result("nb", "shown_rows")
    return kernel.fetch_page(table["id"], 0, 1000)["rows"]


def ran(kernel, code, language="python"):
    response = kernel.execute_python("nb", code) if language == "python" else kernel.execute_sql("nb", code)
    assert response["error"] is None, (code, response["error"])
    return response


def same_rows(kernel, name, filter_spec, sort=None):
    """The Python cell for the filter keeps the rows the grid shows, in its order; returns the code."""
    result_id, reply = cell(kernel, name, filter_spec, sort)
    assert reply["language"] == "python"
    ran(kernel, reply["code"])
    assert rows_of(kernel, f"{name}_filtered") == grid_rows(kernel, result_id, filter_spec, sort), reply["code"]
    return reply["code"]


def where(*conditions, text=""):
    return {"conditions": list(conditions), "where": text}


def test_pandas_code_for_kept_and_left_out_values(nb):
    code = same_rows(nb, "sales", where({"column": 0, "op": "eq", "value": "n"}, {"column": 1, "op": "ge", "value": "1.5"}), {"column": 1, "descending": True})
    assert code == (
        "sales_filtered = sales[\n"
        '    (sales["region"] == "n")\n'
        '    & (sales["amount"] >= 1.5)\n'
        '].sort_values("amount", ascending=False, na_position="last", kind="stable")\n'
        "sales_filtered"
    )
    # Leaving a value out keeps NULLs, as in the grid.
    assert same_rows(nb, "sales", where({"column": 0, "op": "ne", "value": "n"})).startswith('sales_filtered = sales[sales["region"] != "n"]')
    assert '"O\'Brien \\\\d"' in same_rows(nb, "sales", where({"column": 0, "op": "eq", "value": "O'Brien \\d"}))


@pytest.mark.parametrize(
    "condition, mask",
    [
        ({"column": 1, "op": "eq", "value": "0.30000000000000004"}, 'sales["amount"] == 0.30000000000000004'),
        ({"column": 2, "op": "ne", "value": "1"}, 'sales["qty"].ne(1).fillna(True)'),
        ({"column": 2, "op": "ge", "value": "3"}, 'sales["qty"].ge(3).fillna(False)'),
        ({"column": 3, "op": "le", "value": "30"}, 'sales["n"] <= 30'),
        ({"column": 4, "op": "eq", "value": "false"}, 'sales["ok"] == False'),
        ({"column": 5, "op": "le", "value": "2024-02-01 12:30:00"}, 'sales["when"] <= pd.Timestamp("2024-02-01 12:30:00")'),
        ({"column": 7, "op": "ne", "value": "u"}, 'sales["cat"] != "u"'),
        ({"column": 5, "op": "null"}, 'sales["when"].isna()'),
        ({"column": 1, "op": "notNull"}, 'sales["amount"].notna()'),
    ],
)
def test_pandas_code_by_type(nb, condition, mask):
    assert same_rows(nb, "sales", where(condition)).startswith(f"sales_filtered = sales[{mask}]")


def test_a_time_zone(nb):
    table = nb.frame_result("nb", "sales")
    [shown] = [row[6] for row in grid_rows(nb, table["id"], None)[:1]]
    code = same_rows(nb, "sales", where({"column": 6, "op": "eq", "value": shown}))
    assert f'sales["utc"] == pd.Timestamp("{shown}")' in code


def test_histogram_bars(nb):
    # Bars of 20 over 10…60 (integers: inclusive ranges), of 2.5 over 0.3…7.25, and of days.
    ints = {"column": 3, "op": "bin", "bins": {"low": 10, "high": 60, "width": 20, "count": 3}, "index": 1}
    assert 'sales["n"].between(30, 49)' in same_rows(nb, "sales", where(ints))
    last = {"column": 1, "op": "bin", "bins": {"low": 0.3, "high": 7.25, "width": 2.5, "count": 3}, "index": 2}
    assert '(sales["amount"] >= 5.3) & (sales["amount"] <= 7.25)' in same_rows(nb, "sales", where(last))
    day = 86_400_000_000
    start = 1704067200000000  # 2024-01-01
    dates = {"column": 5, "op": "bin", "bins": {"low": start, "high": start + 60 * day, "width": 30 * day, "count": 2}, "index": 0}
    assert 'sales["when"] >= pd.Timestamp("2024-01-01 00:00:00")' in same_rows(nb, "sales", where(dates))


def test_duckdb_where_pandas_has_no_counterpart(nb):
    code = same_rows(nb, "sales", where(text="amount > 1 AND region LIKE 'n%'"), {"column": 3, "descending": True})
    assert code == (
        "# pandas has no exact counterpart to the SQL in the WHERE box: DuckDB filters sales instead.\n"
        'sales_filtered = con.sql("""\n'
        "SELECT * FROM sales\n"
        "WHERE amount > 1 AND region LIKE 'n%'\n"
        "ORDER BY n DESC NULLS LAST\n"
        '""").df()\n'
        "sales_filtered"
    )
    # A backslash makes a raw string, so the SQL reaches DuckDB as written.
    assert 'con.sql(r"""' in same_rows(nb, "sales", where(text="regexp_matches(region, '\\\\d')"))
    # Durations compare differently in pandas than as the grid's text.
    table = nb.frame_result("nb", "sales")
    shown = grid_rows(nb, table["id"], None)[1][8]
    code = same_rows(nb, "sales", where({"column": 8, "op": "eq", "value": shown}))
    assert code.startswith("# pandas has no exact counterpart to this filter on wait (timedelta64")


def test_the_index_shows_as_columns(nb):
    # by_region's index, region, is the grid's first column: the code resets it to filter on it.
    code = same_rows(nb, "by_region", where({"column": 0, "op": "eq", "value": "n"}))
    assert code.startswith("by_region_filtered = by_region.reset_index()  # its index as columns")
    assert 'by_region_filtered = by_region_filtered[by_region_filtered["region"] == "n"]' in code
    # Not when the filter doesn't use it.
    assert same_rows(nb, "by_region", where({"column": 2, "op": "ge", "value": "2"})).startswith(
        'by_region_filtered = by_region[by_region["count"] >= 2]'
    )
    # The WHERE box names it: DuckDB filters the frame with its index reset.
    code = same_rows(nb, "by_region", where(text="region <> 'n'"))
    assert "by_region_filtered = by_region.reset_index()" in code and "FROM by_region_filtered" in code
    # SQL can't see the index.
    for spec in (where({"column": 0, "op": "eq", "value": "n"}), where(text="region = 'n'")):
        with pytest.raises(InvalidFilter, match=r"by_region's index \(region\) shows as columns here"):
            cell(nb, "by_region", spec, language="sql")


def test_sql_cell(nb):
    result_id, reply = cell(nb, "sales", where({"column": 0, "op": "eq", "value": "n"}), {"column": 1, "descending": False}, language="sql")
    assert reply == {
        "language": "sql",
        "code": "-- name: sales_filtered\nSELECT * FROM sales\nWHERE region = 'n'\nORDER BY amount ASC NULLS LAST",
    }
    response = ran(nb, reply["code"], "sql")
    table = response["outputs"][0]["table"]
    assert table["boundTo"] == ["df", "sales_filtered"]
    # As the grid shows them; durations aside, which DuckDB shows one way from pandas and another from Arrow.
    expected = grid_rows(nb, result_id, where({"column": 0, "op": "eq", "value": "n"}), {"column": 1, "descending": False})
    assert [row[:8] for row in table["rows"]] == [row[:8] for row in expected]


def test_a_sql_result_becomes_pandas(nb):
    ran(nb, "-- name: totals\nSELECT range AS id, 'x' || range AS label FROM range(5)", "sql")
    # Still Arrow now, and pandas when the Python cell runs.
    code = same_rows(nb, "totals", where({"column": 1, "op": "eq", "value": "x2"}))
    assert code == 'totals_filtered = totals[totals["label"] == "x2"]\ntotals_filtered'


def test_other_kinds(nb):
    ran(nb, "rel = con.sql('SELECT range AS n FROM range(10)')\nimport pyarrow as pa\nt = pa.table({'x': [3, 1, 2]})")
    code = same_rows(nb, "rel", where({"column": 0, "op": "ge", "value": "5"}), {"column": 0, "descending": True})
    assert code == 'rel_filtered = rel.filter("n >= 5").order("n DESC NULLS LAST")\nrel_filtered'
    code = same_rows(nb, "t", where({"column": 0, "op": "ne", "value": "1"}), {"column": 0, "descending": False})
    assert code.startswith("# DuckDB filters t, and returns an Arrow table.\n") and code.endswith(".to_arrow_table()\nt_filtered")
    assert type(nb.notebooks["nb"].namespace["t_filtered"]).__name__ == "Table"


def test_column_labels(nb):
    ran(nb, "odd = pd.DataFrame({0: [1, 2], 'a b': ['x', 'y'], 'dup': [1, 2]})")
    assert same_rows(nb, "odd", where({"column": 0, "op": "eq", "value": "2"})).startswith("odd_filtered = odd[odd[0] == 2]")
    assert same_rows(nb, "odd", where({"column": 1, "op": "eq", "value": "y"})).startswith('odd_filtered = odd[odd["a b"] == "y"]')


def test_a_frame_that_changed(nb):
    table = nb.frame_result("nb", "sales")
    ran(nb, "sales = sales.drop(columns=['wait'])")
    with pytest.raises(InvalidFilter, match="changed since the panel read it"):
        nb.frame_cell("nb", "sales", table["id"], "python", where({"column": 0, "op": "eq", "value": "n"}), None)
