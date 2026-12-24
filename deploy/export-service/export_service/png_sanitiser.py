"""The one image this service accepts: a company's logo, as a plain PNG.

The bytes come from the browser, so they are untrusted. They are checked chunk
by chunk and written back with IHDR, PLTE, tRNS, IDAT and IEND only, so no text,
time or EXIF chunk (where an editor writes its own name, or a camera a place)
reaches a workbook. Pure Python on purpose: an imaging library would be a native
dependency reading hostile input on every request.
"""
from __future__ import annotations

import base64
import binascii
import math
import re
import struct
import zlib
from dataclasses import dataclass

SIGNATURE = b"\x89PNG\r\n\x1a\n"
_KEPT = {b"IHDR", b"PLTE", b"tRNS", b"IDAT", b"IEND"}
_DEPTHS = {0: {1, 2, 4, 8, 16}, 2: {8, 16}, 3: {1, 2, 4, 8}, 4: {8, 16}, 6: {8, 16}}
_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


class LogoRefused(ValueError):
    """Carries the refusal's stable code as its message."""


@dataclass(frozen=True)
class Logo:
    png: bytes
    width: int
    height: int


@dataclass(frozen=True)
class _Header:
    width: int
    height: int
    depth: int
    colour: int


def chunk(tag: bytes, body: bytes) -> bytes:
    return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", binascii.crc32(tag + body) & 0xFFFFFFFF)


def sanitise_logo(encoded: object, limits: dict[str, int]) -> Logo:
    """Return the rebuilt logo, or refuse."""
    data = _decode(encoded, limits)
    chunks = _chunks(data)
    header = _header(chunks, limits["maxLogoSide"])
    _check_pixels(header, chunks)
    kept = b"".join(chunk(tag, body) for tag, body in chunks if tag in _KEPT)
    return Logo(SIGNATURE + kept, header.width, header.height)


def _decode(encoded: object, limits: dict[str, int]) -> bytes:
    if not isinstance(encoded, str):
        raise LogoRefused("logo_not_png")
    if len(encoded) > limits["maxLogoBase64Length"]:
        raise LogoRefused("logo_too_large")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as error:
        raise LogoRefused("logo_not_png") from error
    if len(data) > limits["maxLogoBytes"]:
        raise LogoRefused("logo_too_large")
    if not data.startswith(SIGNATURE):
        raise LogoRefused("logo_not_png")
    return data


def _chunks(data: bytes) -> list[tuple[bytes, bytes]]:
    """Every chunk up to IEND, each with a correct CRC and nothing after the last."""
    position, found = len(SIGNATURE), []
    while position < len(data):
        tag, body, position = _next_chunk(data, position)
        found.append((tag, body))
        if tag == b"IEND":
            if body or position != len(data):
                raise LogoRefused("logo_trailing_bytes")
            return found
        if tag not in _KEPT and tag[:1].isupper():
            raise LogoRefused("logo_unknown_critical_chunk")
    raise LogoRefused("logo_truncated")


def _next_chunk(data: bytes, position: int) -> tuple[bytes, bytes, int]:
    if position + 12 > len(data):
        raise LogoRefused("logo_truncated")
    (length,) = struct.unpack(">I", data[position : position + 4])
    end = position + 12 + length
    if end > len(data):
        raise LogoRefused("logo_truncated")
    tag = data[position + 4 : position + 8]
    body = data[position + 8 : end - 4]
    if not re.fullmatch(rb"[A-Za-z]{4}", tag):
        raise LogoRefused("logo_bad_chunk")
    if struct.unpack(">I", data[end - 4 : end])[0] != binascii.crc32(tag + body) & 0xFFFFFFFF:
        raise LogoRefused("logo_bad_crc")
    return tag, body, end


def _header(chunks: list[tuple[bytes, bytes]], max_side: int) -> _Header:
    tag, body = chunks[0]
    if tag != b"IHDR" or len(body) != 13:
        raise LogoRefused("logo_bad_header")
    width, height, depth, colour, compression, filtering, interlace = struct.unpack(">IIBBBBB", body)
    if not (1 <= width <= max_side and 1 <= height <= max_side):
        raise LogoRefused("logo_bad_size")
    if depth not in _DEPTHS.get(colour, ()) or compression or filtering or interlace:
        raise LogoRefused("logo_bad_header")
    return _Header(width, height, depth, colour)


def _check_pixels(header: _Header, chunks: list[tuple[bytes, bytes]]) -> None:
    """The image data inflates to exactly the size the header promises."""
    tags = [tag for tag, _ in chunks]
    if tags.count(b"IHDR") != 1 or (header.colour == 3 and b"PLTE" not in tags) or b"IDAT" not in tags:
        raise LogoRefused("logo_bad_chunk")
    stride = 1 + math.ceil(header.width * _CHANNELS[header.colour] * header.depth / 8)
    expected = header.height * stride
    inflater = zlib.decompressobj()
    try:
        # Bounded: a small file that inflates to gigabytes is cut off here.
        pixels = inflater.decompress(b"".join(body for tag, body in chunks if tag == b"IDAT"), expected + 1)
    except zlib.error as error:
        raise LogoRefused("logo_bad_pixels") from error
    if len(pixels) != expected or not inflater.eof or inflater.unused_data or inflater.unconsumed_tail:
        raise LogoRefused("logo_bad_pixels")
    if any(pixels[row * stride] > 4 for row in range(header.height)):
        raise LogoRefused("logo_bad_pixels")
