"""The Umsatzübersicht as the browser posts it (`excel.test.ts` pins the
fixture to the browser's builder), read back from the built file."""
import io
import json
import zipfile
from pathlib import Path

from openpyxl import load_workbook

from styled_samples import b64, build, png

FIXTURE = Path(__file__).parent / "fixtures" / "income_export.json"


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
    assert ws.title == "Umsatzübersicht"
    assert above[0] == "Muster Fahrdienst GmbH"
    assert above[-2:] == ["Umsatzübersicht", "Zeitraum: 05.01.2026 bis 25.01.2026"]
    assert ws.cell(header, 6).value == "Gesamtbetrag ohne Trinkgeld (Versteuert)"
    assert ws.cell(header, 7).value is None


def test_rows_totals_and_nothing_below():
    ws = load_workbook(io.BytesIO(build(document()))).active
    header = row_of(ws, "Datum (von ... bis ...)")
    assert [ws.cell(header + n, 1).value for n in (1, 2, 3)] == [
        "05.01.2026 bis 11.01.2026",
        "12.01.2026 bis 18.01.2026",
        "19.01.2026 bis 25.01.2026",
    ]
    last = ws.cell(header + 1, 6)
    assert last.value == 664.19 and last.number_format == '#,##0.00\\ "€"'
    money = ws.cell(header + 1, 2)
    assert money.value == 226.26 and money.number_format == '#,##0.00\\ "€"'
    total = row_of(ws, "Summe")
    assert ws.cell(total, 2).value == 678.78 and ws.cell(total, 6).value == 1992.57
    assert ws.cell(total, 7).value in (None, "")
    shown = [str(c.value) for r in ws.iter_rows() for c in r if c.value is not None]
    for gone in ("Dashboard", "Rechnungsnummer", "Erstellt am", "Ein Tag umfasst", "04:00"):
        assert not any(gone in value for value in shown), gone
    assert not any(str(c.value).startswith("=") for r in ws.iter_rows() for c in r if c.value is not None)
    assert ws.page_setup.orientation == "landscape"
    assert any("Nicht enthalten: Buchungen vom 02.01.2026" in value for value in shown)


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
