"""The payload contract, version 1, and its validation.

The payload carries VALUES and number formats only. It has no field for a font,
a fill, a border, an alignment, a column width, a freeze pane, a filter or a
merge, so a caller cannot ask for one: formatting is literally plain, like the
files this product's customers already receive from other tools.

    {"version": 1, "sheets": [{"name": "Belege", "rows": [[Cell | null, ...], ...]}]}

    Cell = "text"                          written as a string, never a formula
         | 12.5                            written as a number
         | {"t": "s", "v": "text"}         the same string, spelled out
         | {"t": "n", "v": 12.5, "fmt": F} a number with a number format
         | {"t": "d", "v": "2026-10-19" or "2026-10-19T08:30[:00]", "fmt": F}
                                           a date or date-time, no time zone

A sheet may carry `"header": true`: row 1 is then a header row and gets the one
style Uber's own files give theirs (bold, thin border all round, centred). It is
the only styling the contract can ask for.

F is one of `numberFormats` in contract.json, which the browser client keeps a
copy of; a test fails when the two lists differ.

Version 2, the house style, sits beside version 1 and changes nothing in it. The
caller sends words and typed values, never a format or a colour: the column's
`kind` decides both, from the `styled` block of contract.json.
"""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from datetime import date, datetime, time
from pathlib import Path
from typing import Union

from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE

from .png_sanitiser import Logo, LogoRefused, sanitise_logo

_CONTRACT = json.loads(Path(__file__).with_name("contract.json").read_text(encoding="utf-8"))

VERSION: int = _CONTRACT["version"]
CREATOR: str = _CONTRACT["creator"]
NUMBER_FORMATS: frozenset[str] = frozenset(_CONTRACT["numberFormats"])
LIMITS: dict[str, int] = _CONTRACT["limits"]
_STYLED = _CONTRACT["styled"]
STYLED_VERSION: int = _STYLED["version"]
KINDS: dict[str, dict] = _STYLED["kinds"]
STYLED_LIMITS: dict[str, int] = _STYLED["limits"]
PALETTE: dict[str, str] = _STYLED["palette"]

_FORBIDDEN_SHEET_CHARS = re.compile(r"[\[\]:*?/\\\x00-\x1f]")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DATETIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$")
_TIME = re.compile(r"^\d{2}:\d{2}(:\d{2})?$")
_PAGE_PLACEHOLDERS = re.compile(r"\{pages?\}")


class ContractError(Exception):
    """The caller sent something this service will not write.

    `code` is stable and machine-readable; the browser turns it into a sentence
    in the user's language. Row and column are 1-based, as Excel counts them.
    """

    def __init__(
        self,
        code: str,
        detail: str = "",
        *,
        sheet: str | None = None,
        row: int | None = None,
        column: int | None = None,
    ) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail
        self.sheet = sheet
        self.row = row
        self.column = column


@dataclass(frozen=True)
class Text:
    value: str


@dataclass(frozen=True)
class Number:
    value: Union[int, float]
    fmt: str | None


@dataclass(frozen=True)
class Moment:
    value: Union[date, datetime]
    fmt: str | None


Cell = Union[Text, Number, Moment, None]


@dataclass(frozen=True)
class Sheet:
    name: str
    rows: list[list[Cell]]
    header: bool = False


@dataclass(frozen=True)
class Workbook:
    sheets: list[Sheet]


Value = Union[str, int, float, date, datetime, time, None]


@dataclass(frozen=True)
class Column:
    header: str
    kind: str


@dataclass(frozen=True)
class Totals:
    label: str
    cells: list[Value]


@dataclass(frozen=True)
class TableSheet:
    name: str
    title: str
    columns: list[Column]
    rows: list[list[Value]]
    subtitle: str | None = None
    meta: list[str] = field(default_factory=list)
    totals: Totals | None = None
    notes: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class Letterhead:
    name: str
    lines: list[str]
    logo: Logo | None = None


@dataclass(frozen=True)
class StyledWorkbook:
    sheets: list[TableSheet]
    letterhead: Letterhead | None = None
    page_label: str | None = None


def _reject_constant(name: str) -> None:
    raise ContractError("invalid_payload", f"{name} is not a number Excel can hold")


def parse_payload(raw: bytes) -> Workbook | StyledWorkbook:
    try:
        document = json.loads(raw, parse_constant=_reject_constant)
    except ContractError:
        raise
    except (ValueError, UnicodeDecodeError, RecursionError) as error:
        raise ContractError("invalid_payload", "the body is not valid JSON") from error
    # Only an integer 2 takes the new road; everything else stays on version 1's.
    if isinstance(document, dict) and type(document.get("version")) is int and document["version"] == STYLED_VERSION:
        return _styled_workbook(document)
    return _workbook(document)


def _workbook(document: object) -> Workbook:
    if not isinstance(document, dict) or set(document) != {"version", "sheets"}:
        raise ContractError("invalid_payload", "expected exactly the keys version and sheets")
    if document["version"] != VERSION or isinstance(document["version"], bool):
        raise ContractError("unsupported_version", f"this service reads version {VERSION}")
    sheets = document["sheets"]
    if not isinstance(sheets, list) or not 1 <= len(sheets) <= LIMITS["maxSheets"]:
        raise ContractError("invalid_payload", f"between 1 and {LIMITS['maxSheets']} sheets")
    budget = [LIMITS["maxCells"]]
    parsed = [_sheet(item, budget) for item in sheets]
    _unique_names(parsed)
    return Workbook(parsed)


def _unique_names(sheets: list) -> None:
    seen: set[str] = set()
    for sheet in sheets:
        key = sheet.name.casefold()
        if key in seen:
            raise ContractError("invalid_sheet_name", "sheet names must be unique", sheet=sheet.name)
        seen.add(key)


def _sheet(item: object, budget: list[int]) -> Sheet:
    if not isinstance(item, dict) or not {"name", "rows"} <= set(item) <= {"name", "rows", "header"}:
        raise ContractError("invalid_payload", "a sheet has the keys name and rows, and optionally header")
    if "header" in item and item["header"] is not True:
        raise ContractError("invalid_payload", "header, when present, is true")
    name = _sheet_name(item["name"])
    rows = item["rows"]
    if not isinstance(rows, list) or len(rows) > LIMITS["maxRowsPerSheet"]:
        raise ContractError("too_many_rows", f"at most {LIMITS['maxRowsPerSheet']} rows", sheet=name)
    return Sheet(name, [_row(row, name, index, budget) for index, row in enumerate(rows, 1)], "header" in item)


def _sheet_name(name: object) -> str:
    ok = (
        isinstance(name, str)
        and 1 <= len(name) <= LIMITS["maxSheetNameLength"]
        and name.strip() == name
        and not _FORBIDDEN_SHEET_CHARS.search(name)
        and not name.startswith("'")
        and not name.endswith("'")
        and name.casefold() != "history"
    )
    if not ok:
        shown = name if isinstance(name, str) else ""
        raise ContractError("invalid_sheet_name", "not a name Excel accepts", sheet=shown[:40])
    return name  # type: ignore[return-value]


def _row(row: object, sheet: str, number: int, budget: list[int]) -> list[Cell]:
    if not isinstance(row, list) or len(row) > LIMITS["maxColumns"]:
        raise ContractError("too_many_columns", f"at most {LIMITS['maxColumns']} columns", sheet=sheet, row=number)
    budget[0] -= len(row)
    if budget[0] < 0:
        raise ContractError("too_many_cells", f"at most {LIMITS['maxCells']} cells in all", sheet=sheet, row=number)
    return [_cell(cell, sheet, number, column) for column, cell in enumerate(row, 1)]


def _cell(cell: object, sheet: str, row: int, column: int) -> Cell:
    where = {"sheet": sheet, "row": row, "column": column}
    if cell is None:
        return None
    if isinstance(cell, str):
        return _text(cell, where)
    if isinstance(cell, (int, float)) and not isinstance(cell, bool):
        return _number(cell, None, where)
    if isinstance(cell, dict):
        return _tagged(cell, where)
    raise ContractError("invalid_cell", "a cell is null, a string, a number or a tagged object", **where)


def _tagged(cell: dict, where: dict) -> Cell:
    allowed = {"s": {"t", "v"}, "n": {"t", "v", "fmt"}, "d": {"t", "v", "fmt"}}
    kind = cell.get("t")
    if not isinstance(kind, str) or kind not in allowed or not set(cell) <= allowed[kind] or "v" not in cell:
        raise ContractError("invalid_cell", "unknown or incomplete tagged cell", **where)
    fmt = _format(cell.get("fmt"), where)
    if kind == "s":
        return _text(cell["v"], where)
    if kind == "n":
        return _number(cell["v"], fmt, where)
    return _moment(cell["v"], fmt, where)


def _format(fmt: object, where: dict) -> str | None:
    if fmt is None:
        return None
    if not isinstance(fmt, str) or fmt not in NUMBER_FORMATS:
        raise ContractError("invalid_number_format", "not one of the formats in the contract", **where)
    return fmt


def _text(value: object, where: dict) -> Text:
    if not isinstance(value, str):
        raise ContractError("invalid_cell", "a string cell holds a string", **where)
    if len(value) > LIMITS["maxStringLength"]:
        raise ContractError("cell_too_long", f"Excel holds at most {LIMITS['maxStringLength']} characters", **where)
    return Text(value)


def _number(value: object, fmt: str | None, where: dict) -> Number:
    try:
        usable = isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    except OverflowError:  # an integer too large for a float
        usable = False
    if not usable:
        raise ContractError("invalid_cell", "a number cell holds a finite number", **where)
    return Number(value, fmt)  # type: ignore[arg-type]


def _moment(value: object, fmt: str | None, where: dict) -> Moment:
    try:
        if isinstance(value, str) and _DATE.match(value):
            return Moment(date.fromisoformat(value), fmt)
        if isinstance(value, str) and _DATETIME.match(value):
            return Moment(datetime.fromisoformat(value), fmt)
    except ValueError:
        pass
    raise ContractError("invalid_cell", "a date is YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS]", **where)


# ── Version 2 ────────────────────────────────────────────────────────────────


def _keys(item: object, required: set[str], optional: set[str], what: str) -> dict:
    if not isinstance(item, dict) or not required <= set(item) <= required | optional:
        raise ContractError("invalid_payload", f"{what} has the keys {sorted(required)}")
    return item


def _list(value: object, low: int, high: int, what: str, code: str = "invalid_payload") -> list:
    if not isinstance(value, list) or not low <= len(value) <= high:
        raise ContractError(code, f"{what}: between {low} and {high} entries")
    return value


def _words(value: object, limit: int, what: str, **where) -> str:
    """One string the sheet draws: bounded, and nothing Excel cannot store."""
    if not isinstance(value, str):
        raise ContractError("invalid_payload", f"{what} is a string", **where)
    if len(value) > limit:
        raise ContractError("cell_too_long", f"{what}: at most {limit} characters", **where)
    if ILLEGAL_CHARACTERS_RE.search(value):
        raise ContractError("illegal_character", f"{what}: a control character Excel cannot store", **where)
    return value


def _styled_workbook(document: dict) -> StyledWorkbook:
    _keys(document, {"version", "sheets"}, {"letterhead", "pageLabel"}, "the payload")
    budget = [LIMITS["maxCells"]]
    items = _list(document["sheets"], 1, LIMITS["maxSheets"], "sheets")
    sheets = [_table_sheet(item, budget) for item in items]
    _unique_names(sheets)
    letterhead = _letterhead(document["letterhead"]) if "letterhead" in document else None
    page_label = _page_label(document["pageLabel"]) if "pageLabel" in document else None
    return StyledWorkbook(sheets, letterhead, page_label)


def _page_label(value: object) -> str:
    label = _words(value, STYLED_LIMITS["maxPageLabelLength"], "pageLabel")
    if "{page}" not in label or re.search(r"[{}]", _PAGE_PLACEHOLDERS.sub("", label)):
        raise ContractError("invalid_payload", "pageLabel holds {page}, optionally {pages}, and no other braces")
    return label


def _letterhead(item: object) -> Letterhead:
    _keys(item, {"lines"}, {"logo"}, "the letterhead")
    limit = STYLED_LIMITS["maxLetterheadLineLength"]
    lines = []
    for index, line in enumerate(_list(item["lines"], 1, STYLED_LIMITS["maxLetterheadLines"], "letterhead lines")):
        _keys(line, {"text", "role"}, set(), "a letterhead line")
        if line["role"] != ("name" if index == 0 else "line"):
            raise ContractError("invalid_payload", "exactly the first letterhead line has the role name")
        lines.append(_words(line["text"], limit, "a letterhead line"))
    return Letterhead(lines[0], lines[1:], _logo(item["logo"]) if "logo" in item else None)


def _logo(item: object) -> Logo:
    _keys(item, {"png"}, set(), "the logo")
    try:
        return sanitise_logo(item["png"], STYLED_LIMITS)
    except LogoRefused as error:
        raise ContractError(str(error), "the logo is not a plain PNG this service accepts") from error


def _table_sheet(item: object, budget: list[int]) -> TableSheet:
    required = {"name", "layout", "title", "columns", "rows"}
    _keys(item, required, {"subtitle", "meta", "totals", "notes"}, "a sheet")
    if item["layout"] != "table":
        raise ContractError("invalid_payload", "layout is table")
    name = _sheet_name(item["name"])
    columns = [_column(column, name) for column in _columns(item["columns"], name)]
    _spend(budget, len(columns), name)
    rows = _table_rows(item["rows"], columns, name, budget)
    title_limit = STYLED_LIMITS["maxTitleLength"]
    subtitle = item.get("subtitle")
    return TableSheet(
        name=name,
        title=_words(item["title"], title_limit, "title", sheet=name),
        columns=columns,
        rows=rows,
        subtitle=None if subtitle is None else _words(subtitle, title_limit, "subtitle", sheet=name),
        meta=_lines(item, "meta", "maxMetaLines", "maxMetaLength"),
        totals=_totals(item["totals"], columns, name, budget) if "totals" in item else None,
        notes=_lines(item, "notes", "maxNotes", "maxNoteLength"),
    )


def _lines(item: dict, key: str, count: str, length: str) -> list[str]:
    values = _list(item.get(key, []), 0, STYLED_LIMITS[count], key)
    return [_words(value, STYLED_LIMITS[length], key) for value in values]


def _columns(value: object, sheet: str) -> list:
    if not isinstance(value, list) or not 1 <= len(value) <= LIMITS["maxColumns"]:
        raise ContractError("too_many_columns", f"between 1 and {LIMITS['maxColumns']} columns", sheet=sheet)
    return value


def _column(item: object, sheet: str) -> Column:
    _keys(item, {"header", "kind"}, set(), "a column")
    if not isinstance(item["kind"], str) or item["kind"] not in KINDS:
        raise ContractError("invalid_payload", "unknown column kind", sheet=sheet)
    header = _words(item["header"], STYLED_LIMITS["maxTitleLength"], "a column header", sheet=sheet)
    return Column(header, item["kind"])


def _spend(budget: list[int], cells: int, sheet: str, row: int | None = None) -> None:
    budget[0] -= cells
    if budget[0] < 0:
        raise ContractError("too_many_cells", f"at most {LIMITS['maxCells']} cells in all", sheet=sheet, row=row)


def _table_rows(rows: object, columns: list[Column], sheet: str, budget: list[int]) -> list[list[Value]]:
    if not isinstance(rows, list) or len(rows) > LIMITS["maxRowsPerSheet"]:
        raise ContractError("too_many_rows", f"at most {LIMITS['maxRowsPerSheet']} rows", sheet=sheet)
    parsed = []
    for number, row in enumerate(rows, 1):
        _spend(budget, len(columns), sheet, number)
        parsed.append(_table_row(row, columns, sheet, number))
    return parsed


def _table_row(row: object, columns: list[Column], sheet: str, number: int | None) -> list[Value]:
    if not isinstance(row, list) or len(row) != len(columns):
        raise ContractError("row_width", "a row has one cell per column", sheet=sheet, row=number)
    return [
        _value(cell, column.kind, {"sheet": sheet, "row": number, "column": index})
        for index, (column, cell) in enumerate(zip(columns, row), 1)
    ]


def _totals(item: object, columns: list[Column], sheet: str, budget: list[int]) -> Totals:
    _keys(item, {"label", "cells"}, set(), "totals")
    cells = item["cells"]
    if not isinstance(cells, list) or len(cells) != len(columns):
        raise ContractError("row_width", "totals has one cell per column", sheet=sheet)
    if cells[0] is not None:
        raise ContractError("invalid_payload", "the first totals cell holds the label, so it is null", sheet=sheet)
    _spend(budget, len(columns), sheet)
    label = _words(item["label"], STYLED_LIMITS["maxTitleLength"], "the totals label", sheet=sheet)
    return Totals(label, _table_row(cells, columns, sheet, None))


def _value(cell: object, kind: str, where: dict) -> Value:
    if cell is None:
        return None
    if kind == "text":
        if not isinstance(cell, str):
            raise ContractError("cell_kind_mismatch", "a text column holds strings", **where)
        return _text(cell, where).value
    if kind in ("date", "datetime", "time"):
        return _when(cell, kind, where)
    if isinstance(cell, bool) or not isinstance(cell, (int, float)):
        raise ContractError("cell_kind_mismatch", f"a {kind} column holds numbers", **where)
    number = _number(cell, None, where).value
    if kind == "integer" and number != int(number):
        raise ContractError("cell_kind_mismatch", "an integer column holds whole numbers", **where)
    return number


def _when(cell: object, kind: str, where: dict) -> Value:
    tag = "tm" if kind == "time" else "d"
    if not isinstance(cell, dict) or cell.get("t") != tag:
        raise ContractError("cell_kind_mismatch", f"a {kind} column holds {tag} cells", **where)
    if set(cell) != {"t", "v"}:
        raise ContractError("invalid_cell", "a date or time cell carries t and v only", **where)
    if kind == "time":
        return _clock(cell["v"], where)
    value = _moment(cell["v"], None, where).value
    if isinstance(value, datetime) is not (kind == "datetime"):
        raise ContractError("cell_kind_mismatch", f"not a {kind}", **where)
    return value


def _clock(value: object, where: dict) -> time:
    try:
        if isinstance(value, str) and _TIME.match(value):
            return time.fromisoformat(value)
    except ValueError:
        pass
    raise ContractError("invalid_cell", "a time is HH:MM[:SS]", **where)
