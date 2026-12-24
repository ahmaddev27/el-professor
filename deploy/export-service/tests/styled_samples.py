"""Invented version 2 payloads and logos the styled tests share."""
import base64
import json
import struct
import zlib

from export_service.contract import parse_payload
from export_service.png_sanitiser import SIGNATURE, chunk
from export_service.writer import build_xlsx


def png(width=240, height=96, depth=8, colour=6, interlace=0, extra=(), pixels=None, ihdr=None):
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[colour]
    stride = 1 + (width * channels * depth + 7) // 8
    body = pixels if pixels is not None else bytes(stride) * height
    head = ihdr if ihdr is not None else struct.pack(">IIBBBBB", width, height, depth, colour, 0, 0, interlace)
    parts = [chunk(b"IHDR", head), *[chunk(t, b) for t, b in extra], chunk(b"IDAT", zlib.compress(body)), chunk(b"IEND", b"")]
    return SIGNATURE + b"".join(parts)


def b64(data):
    return base64.b64encode(data).decode()


def sheet(**over):
    base = {
        "name": "Umsätze",
        "layout": "table",
        "title": "Umsätze",
        "meta": ["Zeitraum: 02.11.2026 – 08.11.2026", "Erstellt am 23.12.2026"],
        "columns": [
            {"header": "Datum", "kind": "date"},
            {"header": "Fahrer", "kind": "text"},
            {"header": "Betrag", "kind": "money"},
            {"header": "Fahrten", "kind": "integer"},
            {"header": "Anteil", "kind": "percent"},
        ],
        "rows": [
            [{"t": "d", "v": "2026-11-02"}, "Max Mustermann", 1482.3, 61, 0.42],
            [{"t": "d", "v": "2026-11-03"}, "Erika Musterfrau", 1620.75, 66, 0.58],
        ],
        "totals": {"label": "Gesamt", "cells": [None, None, 3103.05, 127, 1]},
        "notes": ["Erfundene Daten."],
    }
    base.update(over)
    return {k: v for k, v in base.items() if v is not None}


def payload(sheets=None, **over):
    base = {
        "version": 2,
        "letterhead": {
            "lines": [
                {"text": "Muster Mietwagen GmbH", "role": "name"},
                {"text": "Musterstraße 1", "role": "line"},
                {"text": "12345 Musterstadt", "role": "line"},
                {"text": "USt-IdNr. DE000000000", "role": "line"},
            ],
            "logo": {"png": b64(png())},
        },
        "pageLabel": "Seite {page} von {pages}",
        "sheets": sheets or [sheet()],
    }
    base.update(over)
    return {k: v for k, v in base.items() if v is not None}


def build(document):
    return build_xlsx(parse_payload(json.dumps(document).encode()))
