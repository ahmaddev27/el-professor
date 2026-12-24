"""The Umsatzrechnung as the browser posts it (`excelPayload.test.ts` pins the
fixture to the browser's builder), read back from the built file."""
import io
import json
import zipfile
from pathlib import Path

from openpyxl import load_workbook

from styled_samples import b64, build, png

FIXTURE = Path(__file__).parent / "fixtures" / "income_invoice.json"


def document(**letterhead):
    data = json.loads(FIXTURE.read_text(encoding="utf-8"))
    data["letterhead"].update(letterhead)
    return data


def row_of(ws, first: str) -> int:
    return next(row for row in range(1, ws.max_row + 1) if ws.cell(row, 1).value == first)


def test_the_sheet_reads_top_to_bottom_like_the_document():
    ws = load_workbook(io.BytesIO(build(document()))).active
    header = row_of(ws, "Datum (von ... bis ...)")
    above = [ws.cell(row, 1).value for row in range(1, header) if ws.cell(row, 1).value]
    assert ws.title == "Rechnung"
    assert above[0] == "Muster Fahrdienst GmbH"
    assert above[-4:] == [
        "Rechnung",
        "( Die Rechnung wurde laut dem Dashboard erstellt )",
        "Zeitraum: 05.01.2026 bis 25.01.2026",
        "Erstellt am 03.02.2026",
    ]
    assert ws.cell(header, 7).value == "Rechnungsnummer"


def test_rows_totals_and_footnote():
    ws = load_workbook(io.BytesIO(build(document()))).active
    header = row_of(ws, "Datum (von ... bis ...)")
    assert [ws.cell(header + n, 7).value for n in (1, 2, 3)] == ["100", "101 (storniert)", "102"]
    money = ws.cell(header + 1, 2)
    assert money.value == 226.26 and money.number_format == '#,##0.00\\ "€"'
    total = row_of(ws, "Summe")
    assert ws.cell(total, 2).value == 452.52 and ws.cell(total, 7).value in (None, "")
    assert ws.cell(ws.max_row, 1).value.startswith("Ein Tag umfasst")
    assert not any(str(c.value).startswith("=") for r in ws.iter_rows() for c in r if c.value is not None)
    assert ws.page_setup.orientation == "landscape"


def test_the_file_names_the_company_and_nobody_else():
    data = build(document(logo={"png": b64(png())}))
    archive = zipfile.ZipFile(io.BytesIO(data))
    assert any(name.startswith("xl/media/") for name in archive.namelist())
    text = "".join(
        archive.read(name).decode() for name in archive.namelist() if name.endswith((".xml", ".rels"))
    )
    assert "professor" not in text.lower()
    core = archive.read("docProps/core.xml").decode()
    assert "openpyxl" in core and "lastModifiedBy" not in core
