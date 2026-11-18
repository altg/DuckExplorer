"""The DataFrames view: listing each notebook's frames, showing one in the summary panel, deleting one."""

import threading
import time

import pytest

from duckexplorer_kernel import frames
from duckexplorer_kernel.frames import NotAFrame


def ran(response):
    assert response["error"] is None, response["error"]
    return response


def listed(kernel, notebook="nb"):
    [entry] = kernel.list_frames(notebook)["notebooks"]
    assert entry["notebook"] == notebook
    return {frame["name"]: frame for frame in entry["frames"]}


def test_each_kind_of_frame(kernel):
    pd = pytest.importorskip("pandas")
    ran(kernel.execute_sql("nb", "-- name: totals\nSELECT 1 AS id, 'a' AS label"))
    ran(
        kernel.execute_python(
            "nb",
            "import pyarrow as pa\n"
            "sales = pd.DataFrame({'region': ['n', 's', 'e'], 'amount': [1.5, 2.0, 3.25]})\n"
            "arrow = pa.table({'x': list(range(10))})\n"
            "rel = con.sql('SELECT 42::BIGINT AS answer, 1 AS one')\n"
            "_private = sales\n"
            "not_a_frame = [1, 2]\n",
        )
    )
    found = listed(kernel)
    # By name, case aside; the SQL result became pandas when the Python cell ran.
    assert list(found) == ["arrow", "df", "rel", "sales", "totals"]
    sales = found["sales"]
    assert {key: sales[key] for key in ("kind", "rows", "columnCount")} == {"kind": "pandas", "rows": 3, "columnCount": 2}
    assert sales["columns"] == [{"name": "region", "type": "VARCHAR"}, {"name": "amount", "type": "DOUBLE"}]
    assert sales["bytes"] > 0 and "pending" not in sales
    namespace = kernel.notebooks["nb"].namespace
    assert sales["bytes"] == int(namespace["sales"].memory_usage(index=True, deep=False).sum())

    arrow = found["arrow"]
    assert (arrow["kind"], arrow["rows"], arrow["columnCount"], arrow["bytes"]) == ("arrow", 10, 1, namespace["arrow"].nbytes)
    assert arrow["columns"] == [{"name": "x", "type": "BIGINT"}]

    # A relation's rows are not counted (that would run it), and it holds none.
    rel = found["rel"]
    assert (rel["kind"], rel["rows"], rel["columnCount"], rel["bytes"]) == ("relation", None, 2, None)
    assert rel["columns"] == [{"name": "answer", "type": "BIGINT"}, {"name": "one", "type": "INTEGER"}]

    assert found["df"]["kind"] == found["totals"]["kind"] == "pandas"
    assert isinstance(namespace["totals"], pd.DataFrame)


def test_a_sql_result_is_pending_until_a_python_cell_runs(kernel):
    pytest.importorskip("pandas")
    ran(kernel.execute_sql("nb", "-- name: totals\nSELECT range AS n FROM range(5)"))
    found = listed(kernel)
    assert set(found) == {"df", "totals"}
    for frame in found.values():
        assert (frame["kind"], frame["rows"], frame["pending"]) == ("arrow", 5, True)
    ran(kernel.execute_python("nb", "pass"))
    for frame in listed(kernel).values():
        assert frame["kind"] == "pandas" and "pending" not in frame


def test_a_rebound_name(kernel):
    pytest.importorskip("pandas")
    ran(kernel.execute_sql("nb", "SELECT 1 AS n"))
    ran(kernel.execute_python("nb", "df = 'mine'"))
    assert listed(kernel) == {}
    ran(kernel.execute_sql("nb", "SELECT 1 AS n"))
    # Rebound to another frame before the SQL result was turned into pandas: not that result any more.
    ran(kernel.execute_python("nb", "import pyarrow as pa\ndf = pa.table({'m': [1, 2]})"))
    frame = listed(kernel)["df"]
    assert (frame["kind"], frame["rows"]) == ("arrow", 2) and "pending" not in frame


def test_every_notebook_or_one(kernel):
    ran(kernel.execute_sql("a", "SELECT 1 AS n"))
    ran(kernel.execute_python("b", "import pyarrow as pa\nt = pa.table({'x': [1]})"))
    ran(kernel.execute_python("c", "x = 1"))
    everything = {entry["notebook"]: [f["name"] for f in entry["frames"]] for entry in kernel.list_frames()["notebooks"]}
    assert everything == {"a": ["df"], "b": ["t"], "c": []}
    assert [entry["notebook"] for entry in kernel.list_frames("b")["notebooks"]] == ["b"]
    # A notebook that never ran a cell, or was closed, has no Python.
    assert kernel.list_frames("never")["notebooks"] == []
    kernel.forget_notebook("a")
    assert [entry["notebook"] for entry in kernel.list_frames()["notebooks"]] == ["b", "c"]


def test_the_list_is_capped(kernel):
    count = frames.MAX_FRAMES + 5
    ran(kernel.execute_python("nb", f"import pyarrow as pa\nfor i in range({count}):\n    globals()[f't{{i:03}}'] = pa.table({{'a': [i]}})"))
    [entry] = kernel.list_frames("nb")["notebooks"]
    assert len(entry["frames"]) == frames.MAX_FRAMES and entry["more"] == 5
    assert entry["frames"][0]["name"] == "t000"
    # SQL completions take the same first ones.
    assert [f["name"] for f in kernel.sql_catalog("nb")["frames"]] == [f["name"] for f in entry["frames"]]


def test_a_frame_duckdb_cant_read(kernel):
    pytest.importorskip("pandas")
    ran(kernel.execute_python("nb", "odd = pd.DataFrame({'z': [1 + 2j], 'n': [1]})"))
    # Listed with pandas' types; SQL completions leave it out, as SQL can't scan it.
    odd = listed(kernel)["odd"]
    assert odd["columns"] == [{"name": "z", "type": "complex128"}, {"name": "n", "type": "int64"}]
    assert kernel.sql_catalog("nb")["frames"] == []


def test_polars(kernel):
    pytest.importorskip("polars")
    ran(kernel.execute_python("nb", "import polars as pl\np = pl.DataFrame({'a': [1, 2, 3], 'b': ['x', 'y', 'z']})"))
    frame = listed(kernel)["p"]
    assert (frame["kind"], frame["rows"], frame["columnCount"]) == ("polars", 3, 2)
    table = kernel.frame_result("nb", "p")
    assert table["rowCount"] == 3


def test_listing_while_a_cell_runs(kernel):
    ran(kernel.execute_python("nb", "import pyarrow as pa\nt = pa.table({'x': [1]})"))
    cell = threading.Thread(target=kernel.execute_python, args=("nb", "import time\ntime.sleep(1.5)"))
    cell.start()
    try:
        time.sleep(0.2)
        started = time.perf_counter()
        assert list(listed(kernel)) == ["t"]
        assert time.perf_counter() - started < 1.0
        assert cell.is_alive()
    finally:
        cell.join()


def test_frame_result(kernel):
    pytest.importorskip("pandas")
    ran(
        kernel.execute_python(
            "nb",
            "sales = pd.DataFrame({'region': ['n', 's'], 'amount': [1.5, 2.0]})\n"
            "rel = con.sql('SELECT range AS n FROM range(3)')\n",
        )
    )
    table = kernel.frame_result("nb", "sales")
    assert [c["name"] for c in table["columns"]] == ["region", "amount"]
    assert table["rowCount"] == 2 and table["rows"] == [["n", "1.5"], ["s", "2.0"]]
    assert "truncated" not in table
    # The grid's requests work on it like on a cell's result.
    assert kernel.fetch_page(table["id"], 0, 10, {"column": 1, "descending": True})["rows"][0] == ["s", "2.0"]

    rel = kernel.frame_result("nb", "rel")
    assert rel["rowCount"] == 3 and [c["type"] for c in rel["columns"]] == ["BIGINT"]

    # A SQL result that is still Arrow shows as it is.
    ran(kernel.execute_sql("nb", "SELECT 7 AS seven"))
    assert kernel.frame_result("nb", "df")["rows"] == [["7"]]


def test_a_large_frame_is_cut_off_at_the_limit(kernel):
    pytest.importorskip("pandas")
    kernel.configure({"maxResultMemory": 4})
    ran(kernel.execute_python("nb", "big = pd.DataFrame({'s': ['x' * 200] * 100_000})"))
    table = kernel.frame_result("nb", "big")
    assert table["truncated"] is True and 0 < table["rowCount"] < 100_000
    assert listed(kernel)["big"]["rows"] == 100_000  # the frame itself keeps every row


def test_names_that_are_not_frames(kernel):
    ran(kernel.execute_python("nb", "x = 1"))
    for notebook, name in (("nb", "x"), ("nb", "missing"), ("other", "x")):
        with pytest.raises(NotAFrame, match=f"{name} is no longer a DataFrame"):
            kernel.frame_result(notebook, name)
        with pytest.raises(NotAFrame):
            kernel.drop_frame(notebook, name)
    assert kernel.notebooks["nb"].namespace["x"] == 1


def test_drop_frame(kernel):
    ran(kernel.execute_sql("nb", "-- name: totals\nSELECT 1 AS n"))
    assert kernel.drop_frame("nb", "totals") == {}
    state = kernel.notebooks["nb"]
    assert "totals" not in state.namespace and "totals" not in state.pending
    assert list(listed(kernel)) == ["df"]
    assert "df" in state.pending
