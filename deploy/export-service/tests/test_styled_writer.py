"""The house style, read back from the file: through openpyxl, and from the raw
XML for merged cells, which openpyxl's reader hands back without their style."""
import io
import re
import zipfile
from datetime import datetime, time

import pytest
from openpyxl import load_workbook

from styled_samples import build, payload, sheet


def book(document=None):
    return load_workbook(io.BytesIO(build(document or payload())))


def xml(data, name="xl/worksheets/sheet1.xml"):
    return zipfile.ZipFile(io.BytesIO(data)).read(name).decode()


def row_of(ws, first_header="Datum"):
    return next(row for row in range(1, ws.max_row + 1) if ws.cell(row, 1).value == first_header)


def rgb(colour):
    return colour.rgb


def test_the_bands_run_top_to_bottom():
    ws = book().active
    column = [ws.cell(row, 1).value for row in range(1, row_of(ws))]
    assert [v for v in column if v] == [
        "Muster Mietwagen GmbH",
        "Musterstraße 1",
        "12345 Musterstadt",
        "USt-IdNr. DE000000000",
        "Umsätze",
        "Zeitraum: 02.11.2026 – 08.11.2026",
        "Erstellt am 23.12.2026",
    ]
    assert ws["A1"].font.b and ws["A1"].font.sz == 12
    assert ws["A4"].border.bottom.style == "medium" and rgb(ws["A4"].border.bottom.color) == "FF0060FF"


def test_header_data_and_totals_styles():
    ws = book().active
    header = row_of(ws)
    cell = ws.cell(header, 3)
    assert cell.value == "Betrag" and cell.font.b and rgb(cell.font.color) == "FFFFFFFF"
    assert rgb(cell.fill.fgColor) == "FF0060FF" and cell.border.bottom.style == "medium"
    for data_row in (header + 1, header + 2):
        data = ws.cell(data_row, 3)
        assert (data.border.left.style, data.border.bottom.style) == ("thin", "thin")
        assert rgb(data.border.left.color) == "FF9BA0A9"
        assert data.fill.fill_type is None  # no zebra
    totals = ws.cell(header + 4, 3)
    assert totals.value == 3103.05 and totals.font.b and rgb(totals.fill.fgColor) == "FFE3EDFF"
    assert totals.border.top.style == "medium"


def test_values_stay_values_and_each_kind_has_its_format():
    kinds = ["text", "number", "number3", "integer", "money", "percent", "kilometres", "date", "datetime", "time"]
    values = ["x", 1.5, 2.049, 7, 41.47, 0.42, 25880, {"t": "d", "v": "2026-11-02"},
              {"t": "d", "v": "2026-11-02T08:30"}, {"t": "tm", "v": "08:30"}]
    spec = sheet(columns=[{"header": k, "kind": k} for k in kinds], rows=[values, values], totals=None, notes=None)
    ws = book(payload([spec])).active
    row = next(r for r in range(1, ws.max_row + 1) if ws.cell(r, 1).value == "text")
    for data_row in (row + 1, row + 2):
        cells = [ws.cell(data_row, c) for c in range(1, 11)]
        assert [c.number_format for c in cells] == [
            "@", "#,##0.00", "#,##0.000", "#,##0", '#,##0.00\\ "€"', "0.0\\ %", '#,##0\\ "km"',
            "dd.mm.yyyy", "dd.mm.yyyy\\ hh:mm", "hh:mm",
        ]
        assert cells[5].value == 0.42
        assert cells[7].value == datetime(2026, 11, 2)
        assert cells[8].value == datetime(2026, 11, 2, 8, 30)
        assert cells[9].value == time(8, 30)


def test_freeze_filter_and_print_setup():
    data = build(payload())
    ws = load_workbook(io.BytesIO(data)).active
    header = row_of(ws)
    assert ws.freeze_panes == f"A{header + 1}"
    assert ws.auto_filter.ref == f"A{header}:E{header + 2}"
    assert ws.print_title_rows == f"${header}:${header}"
    assert ws.page_setup.paperSize == 9
    assert (ws.page_setup.fitToWidth, ws.page_setup.fitToHeight) == (1, 0)
    assert ws.page_setup.orientation == "portrait"
    assert ws.print_area.endswith(f"$E${ws.max_row}")
    assert ws.sheet_view.showGridLines is False
    footer = re.search(r"<oddFooter>(.*?)</oddFooter>", xml(data), re.S).group(1)
    assert "Seite &amp;P von &amp;N" in footer


def test_a_wide_table_prints_landscape_and_widths_stay_inside_their_caps():
    spec = sheet(columns=[{"header": f"Spalte {i}", "kind": "text"} for i in range(6)],
                 rows=[["w" * 200] * 6], totals=None)
    ws = book(payload([spec])).active
    assert ws.page_setup.orientation == "landscape"
    widths = [ws.column_dimensions[c].width for c in "ABCDEF"]
    assert all(8 <= w <= 50 for w in widths) and max(widths) == 50


def test_an_empty_list_keeps_its_letterhead_and_header():
    spec = sheet(rows=[], totals=None, notes=["Keine Einträge im Zeitraum."])
    ws = book(payload([spec])).active
    header = row_of(ws)
    assert ws.auto_filter.ref == f"A{header}:E{header}"
    assert ws["A1"].value == "Muster Mietwagen GmbH"
    assert ws.cell(header + 2, 1).value == "Keine Einträge im Zeitraum."


def test_a_table_narrower_than_its_letterhead_gets_a_spacer_column():
    spec = sheet(columns=[{"header": "A", "kind": "integer"}], rows=[[1]], totals=None)
    ws = book(payload([spec])).active
    assert ws.column_dimensions["B"].width >= 2 and ws.cell(row_of(ws, "A"), 2).value is None


def test_the_logo_is_anchored_inside_the_letterhead_at_the_right_edge():
    data = build(payload())
    drawing = xml(data, "xl/drawings/drawing1.xml")
    cx, cy = map(int, re.search(r'<ext cx="(\d+)" cy="(\d+)"', drawing).groups())
    block_px = (18 + 3 * 13) * 96 / 72
    assert round(cy / 9525) == round(block_px - 8) and round(cx / cy, 2) == 2.5
    assert int(re.search(r"<row>(\d+)</row>", drawing).group(1)) == 0
    assert any(n.startswith("xl/media/") for n in zipfile.ZipFile(io.BytesIO(data)).namelist())


def test_without_a_letterhead_the_sheet_starts_at_the_title():
    data = build(payload(letterhead=None, pageLabel=None))
    ws = load_workbook(io.BytesIO(data)).active
    assert ws["A1"].value == "Umsätze"
    assert "<oddFooter>" not in xml(data)


def test_merged_cells_keep_the_totals_fill_in_the_raw_file():
    data = build(payload())
    ws = load_workbook(io.BytesIO(data)).active
    row = row_of(ws) + 4
    assert f'<mergeCell ref="A{row}:B{row}"' in xml(data)
    styles = xml(data, "xl/styles.xml")
    formats = re.findall(r"<xf [^>]*>", re.search(r"<cellXfs[^>]*>(.*)</cellXfs>", styles, re.S).group(1))
    fills = re.findall(r"<fill>.*?</fill>|<fill />|<fill/>", styles, re.S)
    covered = re.search(rf'<c r="B{row}"[^>]* s="(\d+)"', xml(data))
    assert covered, "the covered cell is written with a style"
    fill_id = int(re.search(r'fillId="(\d+)"', formats[int(covered.group(1))]).group(1))
    assert "FFE3EDFF" in fills[fill_id]


def test_no_string_field_becomes_a_formula():
    formula = "=1+1"
    spec = sheet(title=formula, subtitle=formula, meta=[formula], notes=[formula],
                 columns=[{"header": formula, "kind": "text"}], rows=[[formula]],
                 totals={"label": formula, "cells": [None]})
    lines = [{"text": formula, "role": "name"}, {"text": formula, "role": "line"}]
    data = build(payload([spec], letterhead={"lines": lines}))
    assert "<f>" not in xml(data) and "<f " not in xml(data)
    cells = [c for row in load_workbook(io.BytesIO(data)).active.iter_rows() for c in row if c.value is not None]
    assert len(cells) == 9 and all(c.value == formula and c.data_type == "s" for c in cells)


def test_every_sheet_gets_its_own_bands():
    data = build(payload([sheet(), sheet(name="Nach Typ", title="Nach Typ")]))
    workbook = load_workbook(io.BytesIO(data))
    assert workbook.sheetnames == ["Umsätze", "Nach Typ"]
    assert all(ws["A1"].value == "Muster Mietwagen GmbH" and ws.freeze_panes for ws in workbook)


def test_a_computed_row_height_never_passes_excels_maximum():
    tall = "\n".join(["Zeile"] * 100)
    columns = [{"header": "Notiz", "kind": "text"}]
    ws = book(payload([sheet(columns=columns, rows=[[tall]], totals=None)])).active
    heights = [d.height for d in ws.row_dimensions.values() if d.height is not None]
    assert max(heights) == 409
