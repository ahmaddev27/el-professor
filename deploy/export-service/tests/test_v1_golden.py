"""Version 1 keeps its bytes: an old browser tab, the simulator's workbooks and
the Fahrtenanalyse report all still send it. The golden parts were captured from
the writer before version 2 existed; only the two timestamps are masked."""
import io
import json
import re
import zipfile
from pathlib import Path

from export_service.contract import parse_payload
from export_service.writer import build_xlsx

GOLDEN = Path(__file__).parent / "fixtures" / "v1-golden"


def _parts(data):
    archive = zipfile.ZipFile(io.BytesIO(data))
    # openpyxl writes a newline inside a cell as the platform's own (CRLF on
    # Windows), so both sides are compared with LF.
    mask = lambda text: re.sub(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", "TIME", text).replace("\r\n", "\n")
    return [[info.filename, mask(archive.read(info).decode("utf-8"))] for info in archive.infolist()]


def test_every_part_of_a_version_1_workbook_is_what_it_was():
    raw = (GOLDEN / "payload.json").read_bytes()
    expected = json.loads((GOLDEN / "parts.json").read_text(encoding="utf-8"))
    actual = _parts(build_xlsx(parse_payload(raw)))
    assert [name for name, _ in actual] == [name for name, _ in expected]
    for (name, got), (_, want) in zip(actual, expected):
        assert got == want, name


def test_negative_control_a_changed_cell_would_be_caught():
    document = json.loads((GOLDEN / "payload.json").read_text(encoding="utf-8"))
    document["sheets"][0]["rows"][1][2] = 55.2
    changed = _parts(build_xlsx(parse_payload(json.dumps(document).encode())))
    assert changed != json.loads((GOLDEN / "parts.json").read_text(encoding="utf-8"))
