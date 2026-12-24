import struct
import zlib

import pytest

from export_service.contract import STYLED_LIMITS
from export_service.png_sanitiser import SIGNATURE, LogoRefused, chunk, sanitise_logo
from styled_samples import b64, png


def refused(encoded):
    with pytest.raises(LogoRefused) as caught:
        sanitise_logo(encoded, STYLED_LIMITS)
    return str(caught.value)


def test_a_plain_png_passes_and_a_second_pass_returns_the_same_bytes():
    logo = sanitise_logo(b64(png()), STYLED_LIMITS)
    assert (logo.width, logo.height) == (240, 96)
    assert sanitise_logo(b64(logo.png), STYLED_LIMITS) == logo


def test_text_time_and_exif_chunks_do_not_travel():
    extra = [(tag, b"Software\x00SecretTool") for tag in (b"tEXt", b"iTXt", b"zTXt", b"eXIf", b"tIME")]
    logo = sanitise_logo(b64(png(extra=extra)), STYLED_LIMITS)
    assert b"SecretTool" not in logo.png and logo.png == png()


def _bad_crc():
    data = bytearray(png())
    data[-1] ^= 1
    return bytes(data)


def _no_iend():
    return png()[:-12]


@pytest.mark.parametrize(
    "data,code",
    [
        (b"GIF89a" + png()[6:], "logo_not_png"),
        (SIGNATURE + chunk(b"tEXt", b"x" * 13) + png()[8:], "logo_bad_header"),
        (png(ihdr=b"\x00" * 12), "logo_bad_header"),
        (png(width=0), "logo_bad_size"),
        (png(width=1001, height=1), "logo_bad_size"),
        (png(colour=2, depth=4), "logo_bad_header"),
        (png(ihdr=struct.pack(">IIBBBBB", 2, 2, 8, 6, 1, 0, 0)), "logo_bad_header"),
        (png(ihdr=struct.pack(">IIBBBBB", 2, 2, 8, 6, 0, 1, 0)), "logo_bad_header"),
        (png(interlace=1), "logo_bad_header"),
        (_bad_crc(), "logo_bad_crc"),
        (png(extra=[(b"ABCD", b"")]), "logo_unknown_critical_chunk"),
        (png(extra=[(b"a1cd", b"")]), "logo_bad_chunk"),
        (png(extra=[(b"IHDR", b"\x00" * 13)]), "logo_bad_chunk"),
        (png(colour=3), "logo_bad_chunk"),
        (_no_iend(), "logo_truncated"),
        (png()[:-3], "logo_truncated"),
        (png() + b"x", "logo_trailing_bytes"),
        (png(width=4, height=4, pixels=bytes(67)), "logo_bad_pixels"),
        (png(width=4, height=4, pixels=bytes(69)), "logo_bad_pixels"),
        (png(width=4, height=4, pixels=bytes([5]) + bytes(67)), "logo_bad_pixels"),
    ],
)
def test_every_refusal(data, code):
    assert refused(b64(data)) == code


def test_a_decompression_bomb_is_cut_off():
    assert refused(b64(png(width=4, height=4, pixels=bytes(20_000_000)))) == "logo_bad_pixels"


def test_the_size_caps():
    assert refused("A" * (STYLED_LIMITS["maxLogoBase64Length"] + 4)) == "logo_too_large"
    assert refused(b64(bytes(STYLED_LIMITS["maxLogoBytes"] + 1))) == "logo_too_large"
    assert refused("not base64 !!") == "logo_not_png"
    assert refused(5) == "logo_not_png"
