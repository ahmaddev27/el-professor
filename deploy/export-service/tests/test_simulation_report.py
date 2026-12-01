"""The simulated month's two reports, written by the service and read back with openpyxl.

The fixtures are the payloads the browser builds for an invented month
(scripts/audit-round4-fixture.mts): the Fahrtenbuch report, ONE sheet in Uber's
18 columns since 01.12.2026, and the internal operational report, which holds
sheets A to H2 (moved there unchanged), L, O and the source sheet. Everything below is computed
from the reopened bytes alone; the only numbers taken from outside the files
are the generator's counts in the sidecar, used where a file cannot know them
(how many route checks there were).
"""
import calendar
import io
import json
import re
from pathlib import Path

import pytest
from openpyxl import load_workbook

from export_service.contract import parse_payload
from export_service.writer import build_xlsx

FIXTURES = Path(__file__).parent / "fixtures"
BOOK_SHEETS = ["SIMULIERT"]
SHEETS = [
    "A Fahrten", "B Monatsuebersicht", "C Summe je Fahrer", "D Summe je Fahrzeug",
    "E Stornierungen", "F Pruefung und Grenzen", "G Routenpruefung",
    "H Ereignisse", "H2 Schichtentscheidungen",
    "L Leerfahrten", "O Schichtplanung",
    "I Quelle und Einstellungen", "SIMULIERT",
]
OPERATIONAL_SHEETS = SHEETS
BOOK_HEADER = [
    "Datum/Uhrzeit Auftragseingang", "Uhrzeit der Auftragsuebermittlung", "Geplante Abholzeit", "Datum der Fahrt",
    "Fahrtstatus", "Standort des Fahrzeugs bei Auftragsuebermittlung", "Uhrzeit des Fahrtbeginns",
    "Uhrzeit des Fahrtendes", "Kennzeichen", "Fahrzeugtyp", "Fahrername", "Fahrpreis", "Trinkgeld", "Kilometer",
    "Zahlungsart", "Abholort", "Zielort", "Vorreservierte Fahrt", "Kennzeichnung",
]
STATUSES = {"ROUTE_VERIFIED", "ROUTE_CONFLICT", "UNVERIFIABLE", "ESTIMATE_ONLY"}


@pytest.fixture(scope="module")
def expected():
    return json.loads((FIXTURES / "simulation_report.expected.json").read_text(encoding="utf-8"))


def reopen(name):
    raw = (FIXTURES / name).read_bytes()
    return load_workbook(io.BytesIO(build_xlsx(parse_payload(raw))))


@pytest.fixture(scope="module")
def fahrtenbuch():
    return reopen("simulation_report.json")


@pytest.fixture(scope="module")
def book():
    # Sheets A to H2 live in the operational report since 01.12.2026.
    return reopen("operational_report.json")


@pytest.fixture(scope="module")
def ops(book):
    return book


def table(book, name):
    """Header dict per data row, keyed by the header text of row 1."""
    rows = list(book[name].iter_rows(values_only=True))
    header = list(rows[0])
    return header, [dict(zip(header, r)) for r in rows[1:]]


def cents(x):
    return round(float(x) * 100)


def test_sheet_names_and_order(fahrtenbuch, ops):
    assert fahrtenbuch.sheetnames == BOOK_SHEETS
    assert ops.sheetnames == OPERATIONAL_SHEETS
    assert all(len(n) <= 31 for n in fahrtenbuch.sheetnames + ops.sheetnames)


def test_the_fahrtenbuch_is_one_sheet_in_ubers_columns_and_says_simuliert(fahrtenbuch, expected):
    rows = list(fahrtenbuch["SIMULIERT"].iter_rows(values_only=True))
    assert list(rows[0]) == BOOK_HEADER
    data, tail = rows[1:-2], rows[-2:]
    assert len(data) == expected["reportRides"]
    assert all(len(r) == 19 and r[18] == "SIMULIERT" for r in data)
    assert all(c is None for c in tail[0])
    assert tail[1][0].startswith("SIMULIERT") and all(c is None for c in tail[1][1:])
    assert all(c.font.bold for c in fahrtenbuch["SIMULIERT"][1])


def test_a_cancelled_ride_carries_the_fee_in_fahrpreis_and_the_null_marker(fahrtenbuch, expected):
    rows = list(fahrtenbuch["SIMULIERT"].iter_rows(values_only=True))[1:-2]
    cancelled = [r for r in rows if r[4] == "storniert"]
    assert len(cancelled) == expected["cancelled"]
    assert sum(cents(r[11]) for r in cancelled) == expected["cancellationFeeCents"]
    assert all(r[6] == "\\N" and r[7] == "\\N" and r[16] == "\\N" and r[12] == 0 and r[13] == 0 for r in cancelled)


@pytest.mark.parametrize("which", ["ops"])
def test_every_row_of_every_sheet_carries_the_label(which, request):
    workbook = request.getfixturevalue(which)
    for name in workbook.sheetnames[:-1]:
        rows = list(workbook[name].iter_rows(values_only=True))
        assert rows[0][0] == "Kennzeichnung", name
        assert len(rows) > 1, name
        for number, row in enumerate(rows[1:], 2):
            assert row[0] == "SIMULIERT", f"{name} row {number}"
    notice = list(workbook["SIMULIERT"].iter_rows(values_only=True))
    assert len(notice) == 1 and len(notice[0]) == 1 and notice[0][0].startswith("SIMULIERT")


@pytest.mark.parametrize("which", ["fahrtenbuch", "book", "ops"])
def test_no_cell_is_a_formula(which, request):
    for sheet in request.getfixturevalue(which).worksheets:
        for row in sheet.iter_rows():
            for cell in row:
                assert cell.data_type != "f", f"{sheet.title}!{cell.coordinate}"


def fares(book):
    _, rides = table(book, "A Fahrten")
    return rides, sum(cents(r["Fahrpreis (EUR)"]) for r in rides if r["Status"] == "abgeschlossen")


def test_no_declined_row_in_the_fahrtenbuch_report(book):
    """No declined order is a row of the book: the generator makes none since 01.12.2026."""
    rides, _ = fares(book)
    assert {r["Status"] for r in rides} <= {"abgeschlossen", "storniert"}
    for sheet in book.worksheets:
        for row in sheet.iter_rows(values_only=True):
            assert "abgelehnt" not in row, sheet.title
            assert not any(isinstance(c, str) and c.startswith("AB0") for c in row), sheet.title


def test_ride_fares_resum_to_b_c_d_and_f(book, expected):
    rides, total = fares(book)
    assert len(rides) == expected["reportRides"]
    assert total == expected["fareCents"] > 0
    for name in ("B Monatsuebersicht", "C Summe je Fahrer", "D Summe je Fahrzeug"):
        _, rows = table(book, name)
        key = "Datum" if name.startswith("B") else ("Fahrer" if name.startswith("C") else "Fahrzeug")
        sums = [r for r in rows if r[key] == "Summe"]
        assert len(sums) == 1, name
        assert cents(sums[0]["Fahrpreise (EUR)"]) == total, name
        body = [r for r in rows if r not in sums]
        assert sum(cents(r["Fahrpreise (EUR)"]) for r in body) == total, f"{name} parts"
        assert sum(cents(r["Stornogebuehren (EUR)"]) for r in body) == cents(sums[0]["Stornogebuehren (EUR)"]), name
        assert sum(r["Fahrten"] for r in body) == sums[0]["Fahrten"] == len(rides), name
    _, checks = table(book, "F Pruefung und Grenzen")
    posten = {r["Posten"]: r for r in checks if r["Abschnitt"] == "Einnahmen des Berichts"}
    value = lambda key: cents(posten[key]["Wert / Summe der Teile"])  # noqa: E731
    assert value("Fahrpreise (EUR)") == total
    assert value("Monatssumme Fahrpreise App + Bar (EUR)") == total
    assert value("Zahlung App (EUR)") + value("Zahlung Bar (EUR)") == total
    # One share since 29.11.2026, D1's on the imported Uber umsatz: F names it and prints no figure for it.
    assert "(D1)" in posten["Unternehmensanteil"]["Wert / Summe der Teile"]
    assert all(r["Ergebnis"] == "OK" and r["Differenz"] == 0 for r in checks if r["Abschnitt"] == "Abgleich")


# The seeded share on the simulated fares that F printed until 29.11.2026, by
# every word its lines used; D1's labels ("Anteil: Grundlage", "Unternehmensanteil")
# use none of them.
OLD_SHARE = re.compile(
    r"monatsanteil|einnahmengrundlage|anspruchsberechtigt|rest, falls abzug|beteiligung|in grundlage|revenueshare|basisincludes",
    re.IGNORECASE)


def test_no_share_on_the_simulated_fares_in_any_sheet(book):
    found = [f"{sheet.title}: {c}" for sheet in book.worksheets for row in sheet.iter_rows(values_only=True)
             for c in row if isinstance(c, str) and (OLD_SHARE.search(c) or c == "Satz (%)")]
    assert found == []
    _, checks = table(book, "F Pruefung und Grenzen")
    assert "Einnahmengrundlage und Monatsanteil" not in {r["Abschnitt"] for r in checks}


def test_cancelled_rides_stay_with_the_company_fee_and_their_status(book, expected):
    rides, _ = fares(book)
    cancelled = [r for r in rides if r["Status"] == "storniert"]
    assert len(cancelled) == expected["cancelled"] > 0
    fee = expected["cancellationFeeUnitCents"]
    assert fee == 600
    assert all(cents(r["Stornogebuehr (EUR)"]) == fee for r in cancelled)
    assert all("Stornogebuehr berechnet" in r["Finanzstatus"] for r in cancelled)
    assert all(cents(r["Fahrpreis (EUR)"]) == 0 for r in cancelled)
    assert sum(cents(r["Stornogebuehr (EUR)"]) for r in cancelled) == expected["cancellationFeeCents"]
    _, e_rows = table(book, "E Stornierungen")
    assert len(e_rows) == len(cancelled)
    assert sum(cents(r["Stornogebuehr (EUR)"]) for r in e_rows) == expected["cancellationFeeCents"]


def test_every_calendar_day_is_a_row_of_b(book, expected):
    _, rows = table(book, "B Monatsuebersicht")
    days = [r["Datum"] for r in rows if r["Datum"] != "Summe"]
    last = calendar.monthrange(expected["year"], expected["month"])[1]
    assert days == [f"{expected['year']}-{expected['month']:02d}-{d:02d}" for d in range(1, last + 1)]
    empty = [r for r in rows if r["Tag ohne Fahrt"] == "Ja"]
    assert empty and all(r["Fahrten"] == 0 and r["Grund"] for r in empty)


def test_g_has_one_row_per_check_with_the_four_statuses(book, expected):
    header, rows = table(book, "G Routenpruefung")
    assert header[0] == "Kennzeichnung" and header[1] == "Gruppierung"
    assert len(rows) == expected["routeChecks"]
    assert {r["Status"] for r in rows} <= STATUSES
    assert {r["Gruppierung"] for r in rows} == {"Fahrzeug", "Fahrer"}
    assert all(r["Quelle"] for r in rows)
    for r in rows:
        if r["Status"] == "ROUTE_VERIFIED":
            # Re-derived from the cells: the gap holds road time, 45 s and the margin.
            assert r["Benoetigt (s)"] == r["Fahrzeit Strasse (s)"] + 45 + r["Sicherheitsreserve (s)"]
            assert r["Luecke (s)"] - r["Benoetigt (s)"] == r["Spielraum (s)"] >= 0
    counted = {s: sum(1 for r in rows if r["Status"] == s) for s in STATUSES}
    assert counted == expected["routeStatuses"]


def test_f_states_the_verdict_apart_from_generation(book, expected):
    _, checks = table(book, "F Pruefung und Grenzen")
    verify = {r["Posten"]: r for r in checks if r["Abschnitt"] == "Pruefung fuer den Export"}
    assert verify["Exportstatus"]["Wert / Summe der Teile"] == expected["verdict"]
    assert verify["Erzeugung"]["Wert / Summe der Teile"].startswith("erzeugt")
    assert "Keine abgelehnten Auftraege im Fahrtenbuch-Bericht" not in verify
    assert expected["verdict"] in expected["fileName"]


# ── The operational report ──────────────────────────────────────────────────

LEG_FIELDS = [
    "Leerfahrt-ID", "Art", "Bezeichnung", "Lauf-ID", "Seed", "Datenart", "Mandant", "Fahrzeug-ID", "Kennzeichen",
    "Fahrer-ID", "Schicht", "Fahrt-ID vorher", "Fahrt-ID nachher", "Von", "Nach", "Abfahrt", "Ankunft",
    "Verfuegbar (s)", "Fahrzeit Strasse (s)", "Strecke (km)", "Sicherheitsreserve (s)", "Benoetigt (s)",
    "Spielraum (s)", "Routingquelle", "Pruefstatus",
]


def test_every_empty_drive_is_a_record_with_every_field(ops, expected):
    header, legs = table(ops, "L Leerfahrten")
    for field in LEG_FIELDS:
        assert field in header, field
    assert len(legs) == expected["legs"] > 0
    assert {(r["Art"], r["Bezeichnung"], r["Datenart"]) for r in legs} == {("REPOSITIONING", "LEERFAHRT", "SIMULATED")}
    assert {r["Lauf-ID"] for r in legs} == {expected["runId"]}
    assert {r["Seed"] for r in legs} == {expected["seed"]}
    assert {r["Mandant"] for r in legs} == {expected["tenantId"]}
    assert all(r["Fahrzeug-ID"] and r["Fahrer-ID"] and r["Fahrt-ID nachher"] for r in legs)
    assert {r["Pruefstatus"] for r in legs} <= STATUSES
    counted = {s: sum(1 for r in legs if r["Pruefstatus"] == s) for s in STATUSES}
    assert counted == expected["legStatuses"]
    for r in legs:
        if r["Pruefstatus"] != "ROUTE_VERIFIED":
            continue
        margin = expected["marginSeconds"] + -(-r["Fahrzeit Strasse (s)"] * expected["marginPercent"] // 100)
        assert r["Sicherheitsreserve (s)"] == margin, r["Leerfahrt-ID"]
        handling = 0 if r["Zweck"] == "Zielort zum Warteplatz" else 45
        assert r["Benoetigt (s)"] == r["Fahrzeit Strasse (s)"] + handling + margin, r["Leerfahrt-ID"]
        assert r["Verfuegbar (s)"] - r["Benoetigt (s)"] == r["Spielraum (s)"] >= 0, r["Leerfahrt-ID"]


def test_legs_point_at_rides_of_the_fahrtenbuch_and_are_none_of_them(book, ops):
    _, rides = table(book, "A Fahrten")
    ride_ids = {r["Fahrt-ID"] for r in rides}
    _, legs = table(ops, "L Leerfahrten")
    assert {r["Fahrt-ID nachher"] for r in legs} <= ride_ids
    assert {r["Fahrt-ID vorher"] for r in legs if r["Fahrt-ID vorher"]} <= ride_ids
    assert not ({r["Leerfahrt-ID"] for r in legs} & ride_ids)
    by_id = {r["Fahrt-ID"]: r for r in rides}
    for leg in legs:
        nxt = by_id[leg["Fahrt-ID nachher"]]
        assert nxt["Status"] == "abgeschlossen"
        assert nxt["Kennzeichen"] == leg["Kennzeichen"] and nxt["Fahrer-ID"] == leg["Fahrer-ID"] and nxt["Schicht"] == leg["Schicht"]


def test_the_operational_report_has_no_declined_or_internal_revenue_sheet(ops):
    assert "M Abgelehnt intern" not in ops.sheetnames
    assert "N Interne Einnahmen" not in ops.sheetnames


def test_scheduling_lists_every_shift_within_its_limits(ops):
    # Round 8: no universal 240-minute floor. A shift is as long as its
    # driver's plan says, at most 360 minutes, its last ride ends by the
    # planned end, and a driver works at most one shift a day. The fixture is
    # a February (no clock change), so the wall-clock strings compare in order.
    _, rows = table(ops, "O Schichtplanung")
    shifts = [r for r in rows if r["Art"] == "Schicht eingeplant"]
    assert shifts
    assert all(0 < r["Dauer (min)"] <= 360 for r in shifts)
    assert all(r["Ende"] <= r["Geplantes Ende"] for r in shifts)
    days = [(r["Fahrer-ID"], r["Tag"]) for r in shifts]
    assert all(driver for driver, _ in days) and len(days) == len(set(days))
