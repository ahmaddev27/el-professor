import json
from datetime import date, datetime, time

import pytest

from export_service.contract import LIMITS, ContractError, StyledWorkbook, parse_payload
from styled_samples import payload, sheet


def parse(document):
    return parse_payload(json.dumps(document).encode())


def code(document):
    with pytest.raises(ContractError) as caught:
        parse(document)
    return caught.value.code


def cell(kind, value):
    return payload([sheet(columns=[{"header": "A", "kind": kind}], rows=[[value]], totals=None)])


def test_the_sample_parses():
    workbook = parse(payload())
    assert isinstance(workbook, StyledWorkbook)
    assert workbook.letterhead.name == "Muster Mietwagen GmbH"
    assert workbook.sheets[0].totals.label == "Gesamt"


def test_only_the_sheets_are_required():
    workbook = parse({"version": 2, "sheets": [sheet(meta=None, totals=None, notes=None)]})
    assert workbook.letterhead is None and workbook.page_label is None


@pytest.mark.parametrize(
    "document",
    [
        payload(extra=1),
        payload([sheet(widths=[1])]),
        payload([sheet(layout="blocks")]),
        payload([{"name": "A", "rows": [["x"]], "header": True}]),
        payload([sheet(columns=[{"header": "A", "kind": "colour"}])]),
        payload([sheet(columns=[{"header": "A", "kind": "text", "fmt": "@"}])]),
        payload(pageLabel="Seite von"),
        payload(pageLabel="{page} {other}"),
        payload(letterhead={"lines": []}),
        payload(letterhead={"lines": [{"text": "A", "role": "line"}]}),
        payload(letterhead={"lines": [{"text": "A", "role": "name"}, {"text": "B", "role": "name"}]}),
        payload(letterhead={"lines": [{"text": "A", "role": "name"}] + [{"text": "B", "role": "line"}] * 6}),
        payload([sheet(meta=["a"] * 5)]),
        payload([sheet(notes=["a"] * 11)]),
        payload([sheet(totals={"label": "G", "cells": [{"t": "d", "v": "2026-11-02"}, None, 1, 1, 1]})]),
    ],
)
def test_the_shape_is_closed(document):
    assert code(document) == "invalid_payload"


@pytest.mark.parametrize(
    "document",
    [payload([sheet(title="x" * 256)]), payload([sheet(meta=["x" * 301])]), payload([sheet(notes=["x" * 1001])]), payload(pageLabel="{page}" + "x" * 100)],
)
def test_over_long_words_are_refused(document):
    assert code(document) == "cell_too_long"


def test_words_hold_no_control_character():
    assert code(payload([sheet(title="a\x01b")])) == "illegal_character"
    assert code(payload(pageLabel="{page}\x00")) == "illegal_character"


@pytest.mark.parametrize("name", ["a/b", "", "x" * 32])
def test_sheet_names(name):
    assert code(payload([sheet(name=name)])) == "invalid_sheet_name"
    assert code(payload([sheet(name="A"), sheet(name="a")])) == "invalid_sheet_name"


def test_every_row_and_the_totals_have_one_cell_per_column():
    short = sheet(rows=[[None, None, None, None]])
    assert code(payload([short])) == "row_width"
    assert code(payload([sheet(totals={"label": "G", "cells": [None]})])) == "row_width"


@pytest.mark.parametrize(
    "kind,good,bad",
    [
        ("text", "=1+1", 1),
        ("number", 1.25, "1,25"),
        ("number3", 2.049, True),
        ("money", 41.47, "41.47"),
        ("percent", 0.42, {"t": "n", "v": 0.42}),
        ("kilometres", 25880, "25880"),
        ("integer", 3.0, 3.5),
        ("date", {"t": "d", "v": "2026-11-02"}, "2026-11-02"),
        ("date", {"t": "d", "v": "2026-11-02"}, {"t": "d", "v": "2026-11-02T08:00"}),
        ("datetime", {"t": "d", "v": "2026-11-02T08:30"}, {"t": "d", "v": "2026-11-02"}),
        ("time", {"t": "tm", "v": "08:30:15"}, {"t": "d", "v": "2026-11-02"}),
    ],
)
def test_a_cell_must_fit_its_column(kind, good, bad):
    parse(cell(kind, good))
    parse(cell(kind, None))
    assert code(cell(kind, bad)) == "cell_kind_mismatch"


def test_parsed_values_are_typed():
    values = [parse(cell(k, v)).sheets[0].rows[0][0] for k, v in (
        ("date", {"t": "d", "v": "2026-11-02"}),
        ("datetime", {"t": "d", "v": "2026-11-02T08:30"}),
        ("time", {"t": "tm", "v": "08:30"}),
    )]
    assert values == [date(2026, 11, 2), datetime(2026, 11, 2, 8, 30), time(8, 30)]


@pytest.mark.parametrize(
    "kind,value",
    [
        ("date", {"t": "d", "v": "2026-11-02", "fmt": "dd.mm.yyyy"}),
        ("time", {"t": "tm", "v": "25:00"}),
        ("time", {"t": "tm", "v": "8:30"}),
        ("date", {"t": "d", "v": "2026-02-30"}),
    ],
)
def test_a_format_or_a_malformed_moment_is_refused(kind, value):
    assert code(cell(kind, value)) == "invalid_cell"


def test_the_cell_budget_counts_header_rows_and_totals(monkeypatch):
    monkeypatch.setitem(LIMITS, "maxCells", 20)  # 5 header + 2 x 5 rows + 5 totals
    parse(payload())
    monkeypatch.setitem(LIMITS, "maxCells", 19)
    assert code(payload()) == "too_many_cells"


def test_a_logo_refusal_reaches_the_caller_by_its_own_code():
    lines = [{"text": "A", "role": "name"}]
    assert code(payload(letterhead={"lines": lines, "logo": {"png": "aGVsbG8="}})) == "logo_not_png"


@pytest.mark.parametrize("version", [3, 2.0, "2", True])
def test_no_other_version_is_read(version):
    assert code(payload(version=version)) in {"unsupported_version", "invalid_payload"}
