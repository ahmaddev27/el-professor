"""Draws a version 2 workbook: the house style of every operational export.

Top to bottom: the company's letterhead and logo, the title and what was asked
for, the column headers, the data, the totals and the notes. The service owns no
word of it. Every string arrives in the payload and is written as a string, and
every figure arrives as a value: nothing here is a formula.

No document property is set beyond openpyxl's own, so the file names its writer
and nobody else.
"""
from __future__ import annotations

import io
import math
from datetime import date, datetime, time

from openpyxl import Workbook as OpenpyxlWorkbook
from openpyxl.drawing.image import Image
from openpyxl.drawing.spreadsheet_drawing import AnchorMarker, OneCellAnchor
from openpyxl.drawing.xdr import XDRPositiveSize2D
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.styles.cell_style import StyleArray
from openpyxl.utils import get_column_letter
from openpyxl.utils.exceptions import IllegalCharacterError
from openpyxl.worksheet.page import PageMargins
from openpyxl.worksheet.properties import PageSetupProperties

from .contract import CREATOR, KINDS, PALETTE, ContractError, Letterhead, StyledWorkbook, TableSheet, Value
from .png_sanitiser import Logo
from .writer import _write_text

FONT = "Calibri"
MIN_WIDTH = 8
LABEL_CAP = 50
PORTRAIT_UNITS = 100  # A4 portrait less 0.5 in margins holds about 100 units of 7 px
LINE_PT = 12.75  # one line of 10 pt Calibri
MAX_ROW_PT = 409  # Excel's maximum row height
EMU_PER_PX = 9525
LOGO_MAX_WIDTH = 260  # px; a wide wordmark is scaled down, never stretched
LOGO_MIN_WIDTH = 48  # px; a mark that would draw narrower is left out


def _argb(name: str) -> str:
    return "FF" + PALETTE[name].lstrip("#").upper()


def _font(size: int, colour: str, bold: bool = False) -> Font:
    return Font(name=FONT, size=size, bold=bold, color=_argb(colour))


def _fill(colour: str) -> PatternFill:
    return PatternFill(fill_type="solid", fgColor=_argb(colour), bgColor=_argb(colour))


def _side(style: str, colour: str) -> Side:
    return Side(style=style, color=_argb(colour))


F_NAME = _font(12, "ink", True)
F_LETTERHEAD = _font(9, "inkMuted")
F_TITLE = _font(15, "ink", True)
F_SUBTITLE = _font(10, "inkMuted")
F_META = _font(9, "inkMuted")
F_HEADER = _font(10, "onBrand", True)
F_BODY = _font(10, "ink")
F_TOTAL = _font(10, "ink", True)
F_NOTE = _font(9, "inkMuted")
FILL_HEADER = _fill("brand")
FILL_TOTAL = _fill("brandSoft")
B_HEADER = Border(
    left=_side("thin", "brandDeep"),
    right=_side("thin", "brandDeep"),
    top=_side("thin", "brandDeep"),
    bottom=_side("medium", "brandDeep"),
)
B_BODY = Border(**{edge: _side("thin", "rule") for edge in ("left", "right", "top", "bottom")})
B_TOTAL = Border(top=_side("medium", "brandDeep"), bottom=_side("thin", "brandDeep"))
B_LETTERHEAD = Border(bottom=_side("medium", "brand"))


class _PngLogo(Image):
    """openpyxl's Image fed with checked PNG bytes. Its own constructor needs
    Pillow, which this service does not carry, so it is deliberately not called."""

    def __init__(self, logo: Logo) -> None:
        self.ref = logo.png
        self.width = logo.width
        self.height = logo.height
        self.format = "png"

    def _data(self) -> bytes:
        return self.ref


def build_styled(workbook: StyledWorkbook) -> bytes:
    book = OpenpyxlWorkbook()
    book.properties.creator = CREATOR
    for index, sheet in enumerate(workbook.sheets):
        target = book.active if index == 0 else book.create_sheet()
        target.title = sheet.name
        _SheetWriter(target, sheet, workbook.letterhead).write(workbook.page_label)
    buffer = io.BytesIO()
    book.save(buffer)
    return buffer.getvalue()


# ── Measuring: what Excel will show, in German ───────────────────────────────


def _german(value: float, decimals: int) -> str:
    return f"{value:,.{decimals}f}".translate(str.maketrans(",.", ".,"))


_SHOWN = {
    "integer": lambda v: _german(v, 0),
    "number": lambda v: _german(v, 2),
    "number3": lambda v: _german(v, 3),
    "money": lambda v: _german(v, 2) + " €",
    "percent": lambda v: _german(v * 100, 1) + " %",
    "kilometres": lambda v: _german(v, 0) + " km",
    "date": lambda v: v.strftime("%d.%m.%Y"),
    "datetime": lambda v: v.strftime("%d.%m.%Y %H:%M"),
    "time": lambda v: v.strftime("%H:%M"),
}


def _longest_line(kind: str, value: Value) -> int:
    if value is None:
        return 0
    if kind == "text":
        return max(len(part) for part in str(value).split("\n"))
    return len(_SHOWN[kind](value))


def _wrapped_lines(text: str, available: float) -> int:
    """How many lines a greedy word wrap needs at `available` characters a line."""
    available = max(1.0, available)
    total = 0
    for paragraph in text.split("\n"):
        line, count = 0.0, 1
        for word in paragraph.split():
            joined = len(word) if line == 0 else line + 1 + len(word)
            if joined > available and line:
                count, joined = count + 1, len(word)
            line = joined
            while line > available:
                count, line = count + 1, line - available
        total += count
    return total


def _label_span(cells: list[Value]) -> int:
    """The label's cell plus the empty totals cells right after it."""
    span = 1
    while span < len(cells) and cells[span] is None:
        span += 1
    return span


def _column_width(sheet: TableSheet, index: int) -> int:
    column = sheet.columns[index]
    cap = KINDS[column.kind]["maxWidth"]
    longest = max((_longest_line(column.kind, row[index]) for row in sheet.rows), default=0)
    if sheet.totals is not None:
        longest = max(longest, _longest_line(column.kind, sheet.totals.cells[index]))
    words = column.header.split()
    header_need = max(max(map(len, words), default=0), math.ceil(len(column.header) / 2)) * 1.08
    content = max(min(math.ceil(longest * 1.08), cap), header_need)
    return int(min(cap, max(MIN_WIDTH, math.ceil(content * 1.05) + 2)))


def _column_widths(sheet: TableSheet) -> list[int]:
    widths = [_column_width(sheet, index) for index in range(len(sheet.columns))]
    if sheet.totals is None:
        return widths
    # The bold label spans the empty totals cells after it and is never cut.
    needed = math.ceil(len(sheet.totals.label) * 1.08 * 1.05) + 2
    deficit = needed - sum(widths[: _label_span(sheet.totals.cells)])
    if deficit > 0:
        widths[0] = min(max(widths[0], LABEL_CAP), widths[0] + deficit)
    return widths


def _pixels(widths: list[int]) -> list[int]:
    return [int(width * 7 + 0.5) for width in widths]


def _logo_size(logo: Logo, block_pt: float) -> tuple[float, float] | None:
    box_height = block_pt * 96 / 72 - 8  # 4 px clear of the top edge and of the rule
    scale = min(1.0, box_height / logo.height, LOGO_MAX_WIDTH / logo.width)
    width, height = logo.width * scale, logo.height * scale
    return (width, height) if width >= LOGO_MIN_WIDTH else None


def _footer_text(label: str) -> str:
    return label.replace("&", "&&").replace("{pages}", "&N").replace("{page}", "&P")


# ── One sheet ────────────────────────────────────────────────────────────────


class _SheetWriter:
    def __init__(self, target, sheet: TableSheet, letterhead: Letterhead | None) -> None:
        self.ws = target
        self.sheet = sheet
        self.letterhead = letterhead
        self.widths = _column_widths(sheet)
        self.row = 1

    def write(self, page_label: str | None) -> None:
        logo_size = self._fit_width()
        if self.letterhead is not None:
            self._write_letterhead(logo_size)
        self._write_titles()
        header_row = self._write_header()
        self._write_rows()
        last_column = get_column_letter(len(self.sheet.columns))
        self.ws.auto_filter.ref = f"A{header_row}:{last_column}{max(self.row - 1, header_row)}"
        self.ws.freeze_panes = f"A{header_row + 1}"
        self._write_totals()
        self._write_notes()
        self._set_up_print(header_row, page_label)

    def _fit_width(self) -> tuple[float, float] | None:
        """Widen a narrow table by one empty column, so the letterhead and the
        logo stay on the page and the logo never covers a header cell."""
        self.sheet_widths = list(self.widths)
        size = None
        if self.letterhead is not None:
            size = self._size_logo()
            need = self._text_pixels() + 8 + (size[0] + 20 if size else 0)
            deficit = need - sum(_pixels(self.widths))
            if deficit > 0:
                self.sheet_widths.append(max(2, math.ceil(deficit / 7)))
        for index, width in enumerate(self.sheet_widths, 1):
            self.ws.column_dimensions[get_column_letter(index)].width = width
        self.units = sum(self.sheet_widths)
        return size

    def _block_points(self) -> float:
        return 18.0 + 13.0 * len(self.letterhead.lines)

    def _size_logo(self) -> tuple[float, float] | None:
        logo = self.letterhead.logo
        return None if logo is None else _logo_size(logo, self._block_points())

    def _text_pixels(self) -> float:
        lines = [len(line) * 6.2 for line in self.letterhead.lines]
        return max([len(self.letterhead.name) * 8.5, *lines])

    def _put_text(self, row: int, column: int, text: str):
        cell = self.ws.cell(row=row, column=column)
        try:
            _write_text(cell, text)
        except IllegalCharacterError as error:
            raise ContractError(
                "illegal_character",
                "a control character Excel cannot store",
                sheet=self.sheet.name,
                row=row,
                column=column,
            ) from error
        return cell

    def _set_height(self, row: int, points: float) -> None:
        self.ws.row_dimensions[row].height = min(MAX_ROW_PT, points)

    def _write_letterhead(self, logo_size: tuple[float, float] | None) -> None:
        lines = [(self.letterhead.name, F_NAME, 18.0)]
        lines += [(line, F_LETTERHEAD, 13.0) for line in self.letterhead.lines]
        for text, font, height in lines:
            cell = self._put_text(self.row, 1, text)
            cell.font = font
            cell.alignment = Alignment(horizontal="left", vertical="center")
            self._set_height(self.row, height)
            self.row += 1
        for column in range(1, len(self.sheet_widths) + 1):
            self.ws.cell(row=self.row - 1, column=column).border = B_LETTERHEAD
        if logo_size is not None:
            self._place_logo(logo_size)
        self._spacer(8.0)

    def _place_logo(self, size: tuple[float, float]) -> None:
        pixels = _pixels(self.sheet_widths)
        left = sum(pixels) - 2 - size[0]
        column, before = 0, 0
        while column < len(pixels) - 1 and before + pixels[column] <= left:
            before += pixels[column]
            column += 1
        marker = AnchorMarker(col=column, colOff=round(max(0, left - before) * EMU_PER_PX), row=0, rowOff=4 * EMU_PER_PX)
        extent = XDRPositiveSize2D(cx=round(size[0] * EMU_PER_PX), cy=round(size[1] * EMU_PER_PX))
        image = _PngLogo(self.letterhead.logo)
        image.anchor = OneCellAnchor(_from=marker, ext=extent)
        self.ws.add_image(image)

    def _spacer(self, height: float) -> None:
        self._set_height(self.row, height)
        self.row += 1

    def _merged_line(self, text: str, font: Font, first: float, following: float, chars_per_unit: float) -> None:
        cell = self._put_text(self.row, 1, text)
        cell.font = font
        cell.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
        columns = len(self.sheet_widths)
        if columns > 1:
            self.ws.merge_cells(start_row=self.row, start_column=1, end_row=self.row, end_column=columns)
        lines = _wrapped_lines(text, (self.units - 1) * chars_per_unit)
        self._set_height(self.row, first + (lines - 1) * following)
        self.row += 1

    def _write_titles(self) -> None:
        self._merged_line(self.sheet.title, F_TITLE, 22.0, 20.0, 0.62)
        if self.sheet.subtitle:
            self._merged_line(self.sheet.subtitle, F_SUBTITLE, 15.0, LINE_PT, 1.0)
        for line in self.sheet.meta:
            self._merged_line(line, F_META, 13.0, 11.5, 1.1)
        self._spacer(6.0)

    def _write_header(self) -> int:
        row, lines = self.row, 1
        for index, column in enumerate(self.sheet.columns, 1):
            cell = self._put_text(row, index, column.header)
            cell.font = F_HEADER
            cell.fill = FILL_HEADER
            cell.border = B_HEADER
            cell.alignment = Alignment(horizontal=KINDS[column.kind]["align"], vertical="center", wrap_text=True)
            lines = max(lines, _wrapped_lines(column.header, (self.widths[index - 1] - 1.5) / 1.08))
        self._set_height(row, lines * LINE_PT + 6)
        self.row += 1
        return row

    def _write_value(self, row: int, column: int, kind: str, value: Value) -> None:
        if value is None:
            return
        if kind == "text":
            self._put_text(row, column, value)
            return
        assert isinstance(value, (int, float, date, datetime, time))
        cell = self.ws.cell(row=row, column=column)
        number_format = cell.number_format
        cell.value = value
        cell.number_format = number_format  # openpyxl restyles a date on assignment

    def _write_rows(self) -> None:
        templates: list[StyleArray | None] = [None] * len(self.sheet.columns)
        for values in self.sheet.rows:
            lines = 1
            for index, (column, value) in enumerate(zip(self.sheet.columns, values)):
                self._style_body_cell(index, column.kind, templates)
                self._write_value(self.row, index + 1, column.kind, value)
                if column.kind == "text" and value:
                    lines = max(lines, _wrapped_lines(value, self.widths[index] - 1.5))
            if lines > 1:
                self._set_height(self.row, lines * LINE_PT + 3)
            self.row += 1

    def _style_body_cell(self, index: int, kind: str, templates: list[StyleArray | None]) -> None:
        """Style the column's first cell, then copy its style to the rest: a
        large sheet costs one style object per column, not one per cell."""
        cell = self.ws.cell(row=self.row, column=index + 1)
        if templates[index] is not None:
            cell._style = StyleArray(templates[index])
            return
        cell.font = F_BODY
        cell.border = B_BODY
        cell.number_format = KINDS[kind]["format"]
        cell.alignment = Alignment(horizontal=KINDS[kind]["align"], vertical="top", wrap_text=kind == "text")
        templates[index] = StyleArray(cell._style)

    def _total_cell(self, column: int, align: str, number_format: str):
        cell = self.ws.cell(row=self.row, column=column)
        cell.font = F_TOTAL
        cell.fill = FILL_TOTAL
        cell.border = B_TOTAL
        cell.number_format = number_format
        cell.alignment = Alignment(horizontal=align, vertical="center")
        return cell

    def _write_totals(self) -> None:
        totals = self.sheet.totals
        if totals is None:
            return
        self._spacer(6.0)  # keeps the totals out of the filter's current region
        span = _label_span(totals.cells)
        self._total_cell(1, "left", "@")
        self._put_text(self.row, 1, totals.label)
        if span > 1:
            self.ws.merge_cells(start_row=self.row, start_column=1, end_row=self.row, end_column=span)
            for column in range(2, span + 1):
                self.ws.cell(row=self.row, column=column).fill = FILL_TOTAL
        for index in range(span, len(self.sheet.columns)):
            kind = self.sheet.columns[index].kind
            self._total_cell(index + 1, KINDS[kind]["align"], KINDS[kind]["format"])
            self._write_value(self.row, index + 1, kind, totals.cells[index])
        self._set_height(self.row, 18.0)
        self.row += 1

    def _write_notes(self) -> None:
        if not self.sheet.notes:
            return
        self._spacer(6.0)
        for note in self.sheet.notes:
            self._merged_line(note, F_NOTE, 13.0, 11.5, 1.1)

    def _set_up_print(self, header_row: int, page_label: str | None) -> None:
        ws = self.ws
        ws.print_title_rows = f"{header_row}:{header_row}"
        ws.print_area = f"A1:{get_column_letter(len(self.sheet_widths))}{self.row - 1}"
        ws.page_setup.paperSize = ws.PAPERSIZE_A4
        ws.page_setup.orientation = "landscape" if self.units > PORTRAIT_UNITS else "portrait"
        ws.page_setup.fitToWidth = 1
        ws.page_setup.fitToHeight = 0
        ws.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
        ws.page_margins = PageMargins(left=0.5, right=0.5, top=0.6, bottom=0.7, header=0.3, footer=0.3)
        ws.sheet_view.showGridLines = False
        if page_label:
            ws.oddFooter.center.text = _footer_text(page_label)
            ws.oddFooter.center.size = 9
            ws.oddFooter.center.color = _argb("inkMuted")[2:]
