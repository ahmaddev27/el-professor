"""A styled file is openpyxl's and nobody else's: no product mark, no property
beyond what openpyxl writes by itself, and no part that only Excel adds."""
import io
import re
import zipfile

from styled_samples import build, payload

PARTS = [
    "docProps/app.xml",
    "docProps/core.xml",
    "xl/theme/theme1.xml",
    "xl/worksheets/sheet1.xml",
    "xl/drawings/drawing1.xml",
    "xl/drawings/_rels/drawing1.xml.rels",
    "xl/worksheets/_rels/sheet1.xml.rels",
    "xl/media/image1.png",
    "xl/styles.xml",
    "_rels/.rels",
    "xl/workbook.xml",
    "xl/_rels/workbook.xml.rels",
    "[Content_Types].xml",
]


def archive():
    return zipfile.ZipFile(io.BytesIO(build(payload())))


def test_the_parts_are_exactly_these():
    assert sorted(archive().namelist()) == sorted(PARTS)


def test_core_properties_hold_openpyxl_and_two_times_and_nothing_else():
    core = archive().read("docProps/core.xml").decode()
    body = re.search(r"<cp:coreProperties[^>]*>(.*)</cp:coreProperties>", core, re.S).group(1)
    assert sorted(re.findall(r"<([\w:]+)[ >]", body)) == ["dc:creator", "dcterms:created", "dcterms:modified"]
    assert ">openpyxl</dc:creator>" in body


def test_the_application_is_openpyxls():
    app = archive().read("docProps/app.xml").decode()
    assert "Openpyxl" in app and "<Company>" not in app and "<Manager>" not in app


def test_no_part_names_the_product():
    z = archive()
    for name in z.namelist():
        assert b"professor" not in z.read(name).lower(), name
