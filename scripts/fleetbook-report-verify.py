"""Read the files of a simulated month back and check them, from their own bytes.

    python scripts/fleetbook-report-verify.py <SIMULIERT_Monatsbericht_….xlsx> <SIMULIERT_Betriebsbericht_….xlsx>
    python scripts/fleetbook-report-verify.py <SIMULIERT_Monatsabschluss_….xlsx>
    python scripts/fleetbook-report-verify.py --cents < values.json   (the rounding seam its vitest uses)
    python scripts/fleetbook-report-verify.py --gross < pairs.json    ([net cents, basis points] -> Umsatz / (1 - r), the gross seam)

External audit round 6. The month comes as two files: the Fahrtenbuch report
(one sheet, `Sheet1`, like Uber's export since 07.12.2026, in Uber's 18 columns plus the label column S, since
01.12.2026) and the operational report, which holds the sheets A to H2 that
were the Fahrtenbuch report until then, beside the empty drives and the
scheduling. The one sheet is read against sheet A: its header, its label, its
notice, its row count and its Fahrpreis column. This script imports nothing from the
generator and nothing from JavaScript: it opens both files with openpyxl and
recomputes, in integer cents and on absolute instants (Europe/Berlin through
zoneinfo):

  - the label on every data row of every sheet, and no formula anywhere;
  - zero declined orders in the Fahrtenbuch report, in any sheet, by status
    (the calendar month generates none since 01.12.2026);
  - the money of the report's own scope: fares, tips and cancellation fees of
    A re-summed against B, C, D; the cancellation fee per row against the
    company setting in I; the report's revenue in F re-derived from A;
  - one share only (owner, 29.11.2026): D1's company share on the imported
    Uber umsatz. No cell of any sheet may name the seeded share on the
    simulated fares that F used to print (basis, rate, amount, remainder).
    Since 13.12.2026 (owner) the month's share rate grosses the fares up to
    Umsatz / (1 - r); that is printed as the source sheet's gross-up rows and
    is no second share row, so this check is unchanged;
  - the calendar: every day of the month (of the chosen days in a range report) a row of B, 24 h or 23/25;
  - overlaps: no vehicle and no driver (by id) holds two rides at once;
  - shifts (parts) at most 360 minutes (no universal floor since Round 8: a
    shift is as long as its driver's plan), the last ride by the planned end;
    at most one Dienst (duty) per driver id and day, of one part or of exactly
    two parts with at least 30 minutes between them and at most 480 minutes of
    work in all (§ 3, § 4 ArbZG); at most 2880 minutes of work per ISO week; and
    the rest between Dienste, not between the two parts of one; from H2, O, I;
  - TÜV and confirmed full-day blocks, read from H and H2;
  - the route sheet G: one row per consecutive completed pair, its gap
    recomputed from A, and for a verified pair road + 45 s + margin <= gap;
  - every empty drive of L: it names a completed ride of A with the same
    vehicle, driver and shift, its margin is recomputed from the options in I,
    and a verified one fits its window;
  - the verdict in F is not VALIDATED while a pair is estimated, unverifiable
    or in conflict;
  - round 8, the return to the base: when I says "Ja", every shift with a
    completed ride ends with exactly one drive from its last ride's Zielort to
    the base coordinates of I, and when "Nein", only a part 1 has one (it ends
    at the base for the break of a two-part Dienst). A last
    drop-off at the base itself is recorded too, as a drive of nothing, so the
    rule has no exception a reader could not see.

The Monatsabschluss (round 8, section 10) is checked on its own: the seven
sheets and the notice, a label of SIMULIERT, IMPORTIERT or ABGELEITET on every
row, no declined order in its Fahrtenbuch, the fares and Uber's turnover
re-summed against the calendar total, every shift's empty kilometres against
its drives, the return drives against the base of sheet 7, every pay header
saying it is configuration, simulated or not booked, no share but D1's, and
the verdict in the file name equal to sheet 7's. Sheet 4's gap is Umsatz minus
the fares; in a grossed-up month (owner, 13.12.2026) it is Umsatz / (1 - r)
minus the fares, under its own header, with r read from the source rows'
"Uber-Provision r (%)" and each day grossed in integer cents, half away from
zero, as the workbook does (--gross is that seam).

One line per check; a check it cannot make says so and is never counted as
passed. Exit 1 when any check fails.
"""
import calendar
import json
import math
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo


BERLIN = ZoneInfo("Europe/Berlin")
UTC = ZoneInfo("UTC")
REPORT_SHEETS = ["Sheet1"]
OPERATIONAL_SHEETS = [
    "A Fahrten", "B Monatsuebersicht", "C Summe je Fahrer", "D Summe je Fahrzeug",
    "E Stornierungen", "F Pruefung und Grenzen", "G Routenpruefung",
    "H Ereignisse", "H2 Schichtentscheidungen",
    "L Leerfahrten", "O Schichtplanung",
    "I Quelle und Einstellungen", "SIMULIERT",
]
# Uber's 18 columns, as the importer names them, then the label (src/utils/fahrtenbuchExport.ts).
BOOK_HEADER = [
    "Datum/Uhrzeit Auftragseingang", "Uhrzeit der Auftragsuebermittlung", "Geplante Abholzeit", "Datum der Fahrt",
    "Fahrtstatus", "Standort des Fahrzeugs bei Auftragsuebermittlung", "Uhrzeit des Fahrtbeginns",
    "Uhrzeit des Fahrtendes", "Kennzeichen", "Fahrzeugtyp", "Fahrername", "Fahrpreis", "Trinkgeld", "Kilometer",
    "Zahlungsart", "Abholort", "Zielort", "Vorreservierte Fahrt", "Kennzeichnung",
]
BOOK_NOTICE_START = "SIMULIERT"
REAL_NOTICE_START = "Zeilen mit IMPORTIERT"
# The second notice row of a month whose fares were calibrated (marker.ts, STUDY_MODE_NOTICE): this text and no other.
STUDY_MODE_NOTICE = "STUDIENMODUS – Fahrpreise auf Ziel-Umsatz kalibriert. Nicht für den Betrieb, nur fuer die Studie."
STATUSES = {"ROUTE_VERIFIED", "ROUTE_CONFLICT", "UNVERIFIABLE", "ESTIMATE_ONLY"}
HANDLING = 45
RETURN_PURPOSE = "letzter Zielort zurueck zum Betriebssitz"
CLOSING_SHEETS = [
    "Fahrtenbuch", "Fahrerschichten", "Lohn und Arbeitszeit", "Uber Tagesabgleich",
    "Fahrzeuge und Leerfahrten", "Kalendermonat", "Pruefung und Herkunft", "SIMULIERT",
]
CLOSING_LABELS = {"SIMULIERT", "IMPORTIERT", "ABGELEITET"}
# A ride typed on a driver note (09.12.2026) is in sheet A as typed: column "Quelle" says so, its places are the office's words and
# were never measured, so the route pairs and the empty drives around it are not checked against them.
NOTE_SOURCE_HEADER = "Quelle"
NOTE_SOURCE_WORD = "laut Notiz"
VERDICTS = ("VALIDATED_FOR_EXPORT", "VERIFICATION_INCOMPLETE", "NOT_VALIDATED")


def load_workbook(path, **options):
    # Imported on first use, so the --cents seam the build's vitest runs needs no openpyxl.
    from openpyxl import load_workbook as openpyxl_load_workbook
    return openpyxl_load_workbook(path, **options)


def cents(x):
    # Half away from zero, as the workbook rounds (Math.round on a km, toCents on money). Python's
    # round() goes half to even: a 7.185 km drive is 718.5 hundredths and read 718 where the file wrote 719.
    if x in (None, ""):
        return 0
    scaled = float(x) * 100
    whole = math.floor(abs(scaled))
    rounded = whole + 1 if abs(scaled) - whole >= 0.5 else whole
    return -rounded if scaled < 0 else rounded


def instant(text):
    """'2026-10-25 02:30:00.123' on the Berlin clock, as an absolute UTC instant; None when not a time."""
    if not isinstance(text, str) or len(text) < 19:
        return None
    wall = datetime.strptime(text[:19], "%Y-%m-%d %H:%M:%S")
    millis = int(text[20:23]) if len(text) >= 23 and text[19] == "." else 0
    local = wall.replace(tzinfo=BERLIN, fold=0)
    back = local.astimezone(UTC).astimezone(BERLIN).replace(tzinfo=None)
    if back != wall:
        return None
    return local.astimezone(UTC) + timedelta(milliseconds=millis)


def table(book, name):
    rows = list(book[name].iter_rows(values_only=True))
    header = list(rows[0])
    return header, [dict(zip(header, r)) for r in rows[1:]]


class Checks:
    def __init__(self):
        self.lines, self.failures = [], []

    def __call__(self, ok, what, detail=""):
        self.lines.append(f"{'ok  ' if ok else 'FAIL'} {what}{'  ' + detail if detail else ''}")
        if not ok:
            self.failures.append(what)

    def info(self, text):
        self.lines.append(f"info {text}")


def check_book(check, report, rides):
    """The Fahrtenbuch report: one sheet, Uber's 18 columns, SIMULIERT two ways (column S and the notice row), one row per ride of A."""
    ws = report["Sheet1"]
    rows = list(ws.iter_rows(values_only=True))
    check(list(rows[0]) == BOOK_HEADER, "report: row 1 is Uber's 18 headers and Kennzeichnung")
    # The data block ends at the first empty row. Real source rides are now normalized into the
    # simulated book and therefore carry SIMULIERT too; they are additional rows beside sheet A.
    end = next((i for i, r in enumerate(rows) if i > 0 and all(c is None for c in r)), len(rows))
    block, tail = rows[1:end], rows[end:]
    data = block
    if len(tail) >= 3 and tail[-1][0] == STUDY_MODE_NOTICE and all(c is None for c in tail[-1][1:]):
        tail = tail[:-1]
    has_real_notice = any(str(r[0]).startswith(REAL_NOTICE_START) for r in tail if r)
    check((len(data) >= len(rides) if has_real_notice else len(data) == len(rides)) and all(r[0] is not None for r in data),
          "report: one row per ride of A, plus normalized source rides", f"{len(data)} rows")
    check(all(r[18] == "SIMULIERT" for r in data), "report: SIMULIERT in column S of every data row")
    want_tail = 3 if has_real_notice else 2
    check(len(tail) == want_tail and all(c is None for c in tail[0]) and str(tail[1][0]).startswith(BOOK_NOTICE_START)
          and all(c is None for c in tail[1][1:])
          and (not has_real_notice or (str(tail[2][0]).startswith(REAL_NOTICE_START) and all(c is None for c in tail[2][1:]))),
          "report: one empty row, then the notice in column A and nothing after but the study-mode notice")
    mismatched = []
    remaining = list(data)
    for ride in rides:
        want = ride["Fahrpreis (EUR)"] if ride["Status"] == "abgeschlossen" else ride["Stornogebuehr (EUR)"]
        word = "abgeschlossen" if ride["Status"] == "abgeschlossen" else "storniert"
        found = next((i for i, row in enumerate(remaining)
                      if cents(row[11]) == cents(want) and row[4] == word and row[8] == ride["Kennzeichen"]), None)
        if found is None:
            mismatched.append(ride["Fahrt-ID"])
        else:
            remaining.pop(found)
    check(not mismatched, "report: Fahrpreis (the fee for a cancellation), status word and plate equal sheet A", f"{len(mismatched)} differ")
    check(all(cents(r[12]) == 0 and cents(r[13]) == 0 and r[6] == "\\N" and r[7] == "\\N" and r[16] == "\\N"
              for r in data if r[4] == "storniert"), "report: a cancelled ride has no tip, km, times or destination")


def labels(check, book, sheets, which):
    for name in sheets[:-1]:
        rows = list(book[name].iter_rows(values_only=True))
        bad = [i + 2 for i, r in enumerate(rows[1:]) if r[0] != "SIMULIERT"]
        check(rows[0][0] == "Kennzeichnung" and not bad, f"{which}: label on every row of {name}", f"{len(rows) - 1} rows")
    formulas = sum(1 for ws in book.worksheets for row in ws.iter_rows() for c in row if c.data_type == "f")
    check(formulas == 0, f"{which}: no formula anywhere", f"{formulas} formula cells")


# The calendar month states one share since 29.11.2026: D1's company share on
# the imported Uber umsatz (the closing's sheet 4, the sources' "Anteil" lines).
# The seeded 30 to 33 % on the simulated fares that sheet F printed until then
# is gone, and a cell naming it, in any sheet of any of the files, is a failure.
# "Satz (%)" is D1's per-day rate in the closing's Uber sheet and nowhere else.
# The gross-up of 13.12.2026 (fares = Umsatz / (1 - r)) prints its rate as
# "Uber-Provision r (%)" in the source rows, which none of these words names.
OLD_SHARE = re.compile(
    r"monatsanteil|einnahmengrundlage|anspruchsberechtigt|rest, falls abzug|beteiligung|in grundlage|revenueshare|basisincludes",
    re.IGNORECASE)
D1_RATE_SHEET = "Uber Tagesabgleich"


def second_share(book):
    """Every cell that names a share on the simulated fares, as 'sheet: text'."""
    found = []
    for ws in book.worksheets:
        for row in ws.iter_rows(values_only=True):
            for c in row:
                if isinstance(c, str) and (OLD_SHARE.search(c) or (c == "Satz (%)" and ws.title != D1_RATE_SHEET)):
                    found.append(f"{ws.title}: {c}")
    return found


def settings_of(book):
    _, rows = table(book, "I Quelle und Einstellungen")
    return {r["Angabe"]: r["Wert"] for r in rows}


MAX_TIP_EUROS = 10  # tipRule.ts: a ride carries a whole euro from 0 to 10 (owner, 18.12.2026)
DISTINCT_TIP_CEILING_EUROS = MAX_TIP_EUROS * (MAX_TIP_EUROS + 1) // 2  # 1 + 2 + ... + 10: no value twice up to here


def max_carried(rides, repeat):
    """The most `rides` rides carry with each value 10, 9, ..., 1 at most `repeat` times (tipRule.ts maxCarried)."""
    left, total = rides, 0
    for value in range(MAX_TIP_EUROS, 0, -1):
        if left == 0:
            break
        take = min(repeat, left)
        total += value * take
        left -= take
    return total


def whole_euro_plan(imported_cents, rides):
    """(euros spread, cents shown as the remainder, how often one value may appear): tipRule.ts wholeEuroTipPlan."""
    c = max(0, int(imported_cents))
    whole = c // 100
    if rides <= 0:
        return 0, c, 1
    if whole <= DISTINCT_TIP_CEILING_EUROS:
        euros = min(whole, max_carried(rides, 1))
        return euros, c - euros * 100, 1
    euros = min(whole, MAX_TIP_EUROS * rides)
    repeat = 1
    while max_carried(rides, repeat) < euros:
        repeat += 1
    return euros, c - euros * 100, repeat


def check_whole_euro_tips(check, done):
    # The owner's tip rule of 18.12.2026: every completed simulated ride carries a whole euro from 0 to 10. Sheet A
    # cannot say which rides one Uber figure was spread over (a week Uber reported as one row is spread over the
    # week), so the sum and the repeat rule are read in the Monatsabschluss, which prints every Uber row.
    off = [r["Fahrt-ID"] for r in done if cents(r["Trinkgeld (EUR)"]) % 100 or not 0 <= cents(r["Trinkgeld (EUR)"]) <= MAX_TIP_EUROS * 100]
    check(not off, "A: every completed ride's tip is a whole euro from 0 to 10", f"{len(off)} of {len(done)} are not{': ' + ', '.join(map(str, off[:4])) if off else ''}")


def chosen_days(text):
    """The first and last day of a range report's "Zeitraum" line ("DD.MM.YYYY bis DD.MM.YYYY"); None for a whole month."""
    found = re.fullmatch(r"(\d{2})\.(\d{2})\.(\d{4}) bis (\d{2})\.(\d{2})\.(\d{4})", str(text or ""))
    if not found:
        return None
    d1, m1, y1, d2, m2, y2 = found.groups()
    return f"{y1}-{m1}-{d1}", f"{y2}-{m2}-{d2}"


def expected_dates(first_row_day, chosen):
    """The calendar days a report must hold: the chosen days, or every day of the month of its first row."""
    year, month = int(first_row_day[:4]), int(first_row_day[5:7])
    last = calendar.monthrange(year, month)[1]
    start, end = (int(chosen[0][8:]), int(chosen[1][8:])) if chosen else (1, last)
    month_text = chosen[0][:7] if chosen else first_row_day[:7]
    return [f"{month_text}-{d:02d}" for d in range(start, end + 1)]


def check_closing_tips(check, book, rides, uber, week_scope):
    # The owner's tip rule of 18.12.2026, read per Uber row of sheet 4 against the simulated rides of the Fahrtenbuch:
    # the rides of that driver whose shift's operating day lies in the row's Datum..Bis carry exactly the whole euros the
    # rule spreads, each a whole euro from 0 to 10, no value more often than the euros need; what is left is the remainder.
    _, shifts = table(book, "Fahrerschichten")
    shift_day = {r["Schicht-ID"]: str(r["Betriebstag"]) for r in shifts}
    done = [r for r in rides if r["Kennzeichnung"] == "SIMULIERT" and r["Status"] == "abgeschlossen"]
    off = [r["Fahrt-ID"] for r in done if cents(r["Trinkgeld (EUR)"]) % 100 or not 0 <= cents(r["Trinkgeld (EUR)"]) <= MAX_TIP_EUROS * 100]
    check(not off, "1: every simulated ride's tip is a whole euro from 0 to 10", f"{len(off)} of {len(done)} are not")
    by_driver = defaultdict(list)
    for r in done:
        by_driver[r["Fahrer-ID"]].append((shift_day.get(r["Schicht"], str(r["Betriebstag"])), r))
    allocated = [u for u in uber if u["Zeilenart"] in ("Tag", week_scope) and "Trinkgeld:" not in str(u["Hinweise"] or "")
                 and isinstance(u["Trinkgeld importiert (EUR)"], (int, float))]
    backed, wrong = set(), []
    for u in allocated:
        scope = [r for day, r in by_driver[u["Fahrer-ID"]] if str(u["Datum"]) <= day <= str(u["Bis"])]
        backed.update(r["Fahrt-ID"] for r in scope)
        tips = [cents(r["Trinkgeld (EUR)"]) for r in scope]
        euros, remainder, repeat = whole_euro_plan(cents(u["Trinkgeld importiert (EUR)"]), len(scope))
        most = max(Counter(t for t in tips if t).values(), default=0)
        if (sum(tips) != euros * 100 or cents(u["Trinkgeld verteilt (EUR, simuliert)"]) != euros * 100
                or cents(u["Trinkgeld-Rest (EUR, angezeigt, nicht auf Fahrten)"]) != remainder or most > repeat):
            wrong.append(f"{u['Fahrer-ID']} {u['Datum']}")
    check(not wrong, "4 = 1: each Uber tip is spread in whole euros, no value more often than the euros need, the rest shown",
          f"{len(allocated)} rows, {len(wrong)} wrong{': ' + ', '.join(wrong[:4]) if wrong else ''}")
    stray = [r["Fahrt-ID"] for r in done if cents(r["Trinkgeld (EUR)"]) and r["Fahrt-ID"] not in backed]
    check(not stray, "4 = 1: no tip on a ride outside every Uber row that was spread", f"{len(stray)} rides")


def verify(report_path, ops_path):
    check = Checks()
    report = load_workbook(report_path, read_only=False)
    ops = load_workbook(ops_path, read_only=False)
    book = ops  # sheets A to H2 live in the operational report since 01.12.2026
    check(report.sheetnames == REPORT_SHEETS, "report: exactly one sheet, Sheet1", " | ".join(report.sheetnames))
    check(ops.sheetnames == OPERATIONAL_SHEETS, "operational: sheets and their order", " | ".join(ops.sheetnames))
    labels(check, ops, OPERATIONAL_SHEETS, "operational")
    formulas = sum(1 for ws in report.worksheets for row in ws.iter_rows() for c in row if c.data_type == "f")
    check(formulas == 0, "report: no formula anywhere", f"{formulas} formula cells")
    source = settings_of(book)
    check.info(f"source: run {source.get('Lauf-ID')}")

    # ── A: the report's rides ────────────────────────────────────────────────
    _, rides = table(book, "A Fahrten")
    by_id = {r["Fahrt-ID"]: r for r in rides}
    typed = {r["Fahrt-ID"] for r in rides if str(r.get(NOTE_SOURCE_HEADER) or "").startswith(NOTE_SOURCE_WORD)}
    done = [r for r in rides if r["Status"] == "abgeschlossen"]
    cancelled = [r for r in rides if r["Status"] == "storniert"]
    check_book(check, report, rides)
    check([r["Nr"] for r in rides] == list(range(1, len(rides) + 1)), "A: row numbers 1..n without gap", f"{len(rides)} rides")
    check(len(by_id) == len(rides), "A: every Fahrt-ID unique")
    check({r["Status"] for r in rides} <= {"abgeschlossen", "storniert"}, "A: only completed and cancelled rides",
          json.dumps(Counter(r["Status"] for r in rides)))

    leaks = []
    for ws in [*book.worksheets, *report.worksheets]:
        for row in ws.iter_rows(values_only=True):
            if "abgelehnt" in row:
                leaks.append(ws.title)
    check(not leaks, "report: zero declined orders, by status, in every sheet", f"leaks in {sorted(set(leaks))}")

    fare = sum(cents(r["Fahrpreis (EUR)"]) for r in done)
    tips = sum(cents(r["Trinkgeld (EUR)"]) for r in done)
    storno = sum(cents(r["Stornogebuehr (EUR)"]) for r in cancelled)
    charged = source.get("Einstellung cancellationFeeEnabled") == "Ja"
    unit = int(source.get("Einstellung cancellationFeeCents") or 0)
    expected_fee = unit if charged else 0
    check(all(cents(r["Stornogebuehr (EUR)"]) == expected_fee and cents(r["Fahrpreis (EUR)"]) == 0 for r in cancelled),
          "A: every cancellation carries the company fee and no fare", f"{len(cancelled)} x {expected_fee} cents")
    check(all(r["Finanzstatus"] for r in rides), "A: every ride states its financial status")
    check(all(cents(r["Stornogebuehr (EUR)"]) == 0 for r in done), "A: no completed ride carries a cancellation fee")
    check_whole_euro_tips(check, done)

    for name, key in (("B Monatsuebersicht", "Datum"), ("C Summe je Fahrer", "Fahrer"), ("D Summe je Fahrzeug", "Fahrzeug")):
        _, rows = table(book, name)
        total = [r for r in rows if r[key] == "Summe"]
        parts = [r for r in rows if r[key] != "Summe"]
        ok = len(total) == 1
        for col, want in (("Fahrpreise (EUR)", fare), ("Trinkgeld (EUR)", tips), ("Stornogebuehren (EUR)", storno)):
            check(ok and cents(total[0][col]) == want == sum(cents(r[col]) for r in parts), f"{col} of A = Summe of {name} = its parts",
                  f"{want / 100:.2f} EUR")
        check(ok and total[0]["Fahrten"] == len(rides) == sum(r["Fahrten"] for r in parts), f"rides of A = Summe of {name} = its parts")
    _, e_rows = table(book, "E Stornierungen")
    check(len(e_rows) == len(cancelled) and sum(cents(r["Stornogebuehr (EUR)"]) for r in e_rows) == storno,
          "cancellations of A = sheet E", f"{len(e_rows)} rows, {storno / 100:.2f} EUR")

    # ── F: the report's revenue, one share, verdict ──────────────────────────
    _, f_rows = table(book, "F Pruefung und Grenzen")
    posten = {r["Posten"]: r["Wert / Summe der Teile"] for r in f_rows if r["Abschnitt"] == "Einnahmen des Berichts"}
    verify_rows = {r["Posten"]: r for r in f_rows if r["Abschnitt"] == "Pruefung fuer den Export"}
    check(all(r["Ergebnis"] == "OK" and r["Differenz"] == 0 for r in f_rows if r["Abschnitt"] == "Abgleich"),
          "F: every reconciliation line is OK")
    check(cents(posten.get("Fahrpreise (EUR)")) == fare and cents(posten.get("Trinkgeld (EUR)")) == tips
          and cents(posten.get("Stornogebuehren (EUR)")) == storno,
          "F: the report's fares, tips and cancellation fees re-derived from A, no decline fee in them",
          f"{fare / 100:.2f} / {tips / 100:.2f} / {storno / 100:.2f} EUR")
    check(cents(posten.get("Zahlung App (EUR)")) + cents(posten.get("Zahlung Bar (EUR)")) == fare,
          "F: App + Bar = the fares of A")
    seconds = second_share(ops) + [f"(report) {c}" for c in second_share(report)]
    check(not seconds, "report and operational: no second share row on the simulated fares, only D1's on the imported umsatz",
          "; ".join(seconds[:6]) or "none")
    verdict = verify_rows.get("Exportstatus", {}).get("Wert / Summe der Teile")
    check(verdict in ("VALIDATED_FOR_EXPORT", "VERIFICATION_INCOMPLETE", "NOT_VALIDATED"), "F: states a verdict", str(verdict))
    check(str(verdict) in str(report_path), "the verdict is in the file name", str(verdict))

    # ── rides typed on a note: the sheet F line, sheet H and the verdict agree with A ─────────────
    note_line = next((r["Wert / Summe der Teile"] for r in f_rows
                      if r["Abschnitt"] == "Pruefergebnisse und Einschraenkungen" and r["Posten"] == "Fahrten laut Notiz"), None)
    check((note_line is None) == (not typed and "Fahrt laut Notiz nicht platziert" not in
                                    {r[3] for r in book["H Ereignisse"].iter_rows(values_only=True) if len(r) > 3}),
          "F: the line 'Fahrten laut Notiz' is there exactly when a ride was typed on a note", str(note_line))
    if note_line is not None:
        found = re.fullmatch(r"(\d+), davon nicht platziert: (\d+)", str(note_line))
        check(bool(found), "F: the line reads 'n, davon nicht platziert: m'", str(note_line))
        seen, unplaced = (int(found[1]), int(found[2])) if found else (0, 0)
        h_rows = list(book["H Ereignisse"].iter_rows(values_only=True))
        start = next((i for i, r in enumerate(h_rows) if len(r) > 1 and r[1] == "Fahrt laut Notiz"), None)
        listed = [r for r in h_rows[start + 1:] if r[1]] if start is not None else []
        shown = [r for r in listed if r[11] in ("ja", "nein")]
        check(len(shown) == seen and sum(1 for r in shown if r[11] == "ja") == len(typed) == seen - unplaced,
              "H: one row per ride typed on a note; the placed ones are the rides of A marked laut Notiz",
              f"{len(shown)} rows, {len(typed)} placed in A, F says {seen} / {unplaced}")
        by_note_ride = {str(r["Quelle"]).rsplit(" / ", 1)[-1]: r for r in rides if r["Fahrt-ID"] in typed}
        as_typed = [r[1] for r in shown if r[11] == "ja" and not (
            r[1] in by_note_ride and by_note_ride[r[1]]["Abholort"] == r[6] and by_note_ride[r[1]]["Zielort"] == r[7]
            and by_note_ride[r[1]]["Kilometer"] == r[8] and by_note_ride[r[1]]["Fahrtbeginn"] == r[9]
            and by_note_ride[r[1]]["Fahrtende"] == r[10] and by_note_ride[r[1]]["Fahrer"] == r[4]
            and by_note_ride[r[1]]["Kennzeichen"] == r[5])]
        check(not as_typed, "A: every placed ride typed on a note carries its sheet H row's addresses, km, times, driver and plate",
              f"{len(as_typed)} differ")
        flagged = [r for r in h_rows if len(r) > 3 and r[3] == "Fahrt laut Notiz nicht platziert"]
        check(len(flagged) == unplaced and all(r[1] == "Fahrer" for r in flagged),
              "H: every ride not placed is a discrepancy row naming its note's driver", f"{len(flagged)} rows, {unplaced} not placed")
        check(not (unplaced and verdict == "VALIDATED_FOR_EXPORT"), "F: not VALIDATED while a ride typed on a note is not placed",
              f"{unplaced} not placed, verdict {verdict}")

    # ── B: the calendar ──────────────────────────────────────────────────────
    _, b_rows = table(book, "B Monatsuebersicht")
    days = [r for r in b_rows if r["Datum"] != "Summe"]
    expected_days = expected_dates(days[0]["Datum"], chosen_days(settings_of(book).get("Zeitraum")))
    check([r["Datum"] for r in days] == expected_days, "B: every calendar day is a row", f"{len(days)} days")
    odd = {r["Datum"]: r["Stunden"] for r in days if r["Stunden"] != 24}
    check(all(h in (23, 25) for h in odd.values()), "B: a day is 24 h, or 23/25 on a clock change", json.dumps(odd))
    zero = [r for r in days if r["Tag ohne Fahrt"] == "Ja"]
    check(all(r["Fahrten"] == 0 and r["Grund"] for r in zero), "B: every zero-ride day has no ride and a reason", f"{len(zero)} days")

    # ── overlaps and shifts ──────────────────────────────────────────────────
    unreadable = [r["Fahrt-ID"] for r in done if not (instant(r["Fahrtbeginn"]) and instant(r["Fahrtende"]))]
    check(not unreadable, "A: every completed ride has a readable start and end", f"{len(unreadable)} unreadable")

    def overlaps(key):
        groups = defaultdict(list)
        for r in done:
            s, e = instant(r["Fahrtbeginn"]), instant(r["Fahrtende"])
            if s and e:
                groups[r[key]].append((s, e))
        return sum(sum(1 for a, b in zip(sorted(v), sorted(v)[1:]) if b[0] < a[1]) for v in groups.values())
    check(overlaps("Kennzeichen") == 0, "no vehicle holds two rides at once")
    check(overlaps("Fahrer-ID") == 0, "no driver (by id) holds two rides at once")

    _, decisions = table(book, "H2 Schichtentscheidungen")
    accepted = [d for d in decisions if str(d["Ergebnis"]).startswith("eingeplant")]
    lengths = [(instant(d["Schichtende"] + ".000") - instant(d["Schichtbeginn"] + ".000")).total_seconds() / 60 for d in accepted]
    outside = [round(m) for m in lengths if m <= 0 or m > 360]
    check(accepted and not outside, "H2: every accepted shift is longer than 0 and at most 360 minutes",
          f"{len(accepted)} shifts, min {round(min(lengths))} max {round(max(lengths))}" if lengths else "no shift")
    _, planning = table(ops, "O Schichtplanung")
    planned = [r for r in planning if r["Art"] == "Schicht eingeplant"]
    spans = [(r, instant(r["Beginn"]), instant(r["Geplantes Ende"]), instant(r["Ende"])) for r in planned]
    unreadable = [r["Schicht"] for r, b, p, e in spans if not (b and p and e)]
    too_long = [r["Schicht"] for r, b, p, e in spans if b and p and (p - b).total_seconds() / 60 > 360]
    late = [r["Schicht"] for r, b, p, e in spans if p and e and e > p]
    check(len(planned) == len(accepted) and not unreadable and not too_long and not late,
          "O: the same shifts, each planned for at most 360 minutes, the last ride by its planned end",
          f"{len(planned)} shifts; {len(unreadable)} unreadable, {len(too_long)} over 360, {len(late)} ending late")
    duties = defaultdict(list)
    for r, b, p, e in spans:
        duties[r["Dienst"] or r["Schicht"]].append((r, b, p))
    per_day = defaultdict(set)
    for did, parts in duties.items():
        per_day[(parts[0][0]["Fahrer-ID"], str(parts[0][0]["Tag"]))].add(did)
    twice = sorted(k for k, ids in per_day.items() if len(ids) > 1)
    check(all(r["Fahrer-ID"] for r in planned) and not twice, "O: every shift names its driver id, at most one Dienst per driver and day",
          f"{len(per_day)} driver-days" + (f"; twice: {twice[:3]}" if twice else ""))
    bad_duty = []
    for did, parts in duties.items():
        parts.sort(key=lambda x: x[1] or datetime.min.replace(tzinfo=UTC))
        nums = [x[0]["Teil"] for x in parts]
        if len(parts) == 1:
            if nums[0] not in ("", None):
                bad_duty.append(did)
            continue
        if len(parts) != 2 or nums != [1, 2] or not all(x[1] and x[2] for x in parts):
            bad_duty.append(did)
            continue
        gap = (parts[1][1] - parts[0][2]).total_seconds() / 60
        work = sum((x[2] - x[1]).total_seconds() / 60 for x in parts)
        if gap < 30 or work > 480 or parts[0][0]["Kennzeichen"] != parts[1][0]["Kennzeichen"]:
            bad_duty.append(did)
    check(not bad_duty, "O: a Dienst is one part, or parts 1 and 2 on one vehicle with a break of at least 30 minutes and at most 480 minutes of work",
          f"{len(duties)} Dienste, {len(bad_duty)} wrong")
    weeks = defaultdict(float)
    for parts in duties.values():
        day = datetime.strptime(str(parts[0][0]["Tag"]), "%Y-%m-%d").date()
        monday = day - timedelta(days=day.weekday())
        weeks[(parts[0][0]["Fahrer-ID"], monday)] += sum((x[2] - x[1]).total_seconds() / 60 for x in parts if x[1] and x[2])
    over = sorted(k for k, m in weeks.items() if m > 2880)
    check(not over, "O: at most 2880 minutes (48 h) of work per driver and ISO week", f"{len(weeks)} driver-weeks, {len(over)} over")
    rest = settings_of(book).get("Option minDriverRestMinutes")
    if isinstance(rest, (int, float)):
        by_driver = defaultdict(list)
        for parts in duties.values():
            starts = [x[1] for x in parts if x[1]]
            ends = [x[2] for x in parts if x[2]]
            if starts and ends:
                by_driver[parts[0][0]["Fahrer-ID"]].append((min(starts), max(ends)))
        short_rest = sum(1 for v in by_driver.values() for a, b in zip(sorted(v), sorted(v)[1:])
                         if (b[0] - a[1]).total_seconds() / 60 < rest)
        check(short_rest == 0, f"O: at least {rest} minutes of rest between two Dienste of one driver",
              f"{short_rest} pairs short")
    else:
        check(False, "O: rest between two shifts of one driver", "cannot be checked: I names no Option minDriverRestMinutes")

    blocked_days = {(r["Kennzeichen"], str(r["Tag"])) for r in decisions if r.get("Code") == "vehicle_tuev_expired"}
    on_blocked = [r["Fahrt-ID"] for r in done if (r["Kennzeichen"], str(r["Datum der Fahrt"])) in blocked_days]
    check(not on_blocked, "no ride of a vehicle on a day its TÜV had expired", f"{len(blocked_days)} vehicle-days blocked")

    _, events = table(book, "H Ereignisse")

    def window(text):
        parts = str(text or "").split(" bis ")
        if len(parts) != 2 or len(parts[0]) != 10 or len(parts[1]) != 10:
            return None
        a = datetime.strptime(parts[0], "%Y-%m-%d").replace(tzinfo=BERLIN)
        b = (datetime.strptime(parts[1], "%Y-%m-%d") + timedelta(days=1)).replace(tzinfo=BERLIN)
        return a, b
    confirmed = [e for e in events if e.get("Betrifft") == "Fahrer" and e.get("Quelle") == "driver_note"
                 and e.get("Sicherheit") == "bestaetigt" and e.get("Wirkung") == "hard_block"]
    inside = []
    for e in confirmed:
        w = window(e.get("Zeitraum"))
        if w is None:
            check(False, "a confirmed block with clock times", "not checked by this script")
            continue
        for r in done:
            s_, e_ = instant(r["Fahrtbeginn"]), instant(r["Fahrtende"])
            if r["Fahrer"] == e.get("Bezeichnung") and s_ and e_ and s_ < w[1] and e_ > w[0]:
                inside.append(r["Fahrt-ID"])
    check(not inside, "no ride of a driver inside a confirmed full-day block", f"{len(confirmed)} blocks")
    review = Counter(d["Code"] for d in decisions if d["Ergebnis"] == "eingeplant, zu pruefen")
    check.info(f"shifts accepted for human review, by cause: {json.dumps(review)}")

    # ── G: the route check ───────────────────────────────────────────────────
    margin_s = int(source.get("Option repositioningMarginSeconds") or 0)
    margin_p = float(source.get("Option repositioningMarginPercent") or 0)

    def margin(road):
        return margin_s + math.ceil(road * margin_p / 100)

    _, g_rows = table(book, "G Routenpruefung")
    pairs = set()
    for key in ("Kennzeichen", "Fahrer-ID"):
        groups = defaultdict(list)
        for r in done:
            groups[r[key]].append((instant(r["Fahrtbeginn"]), r["Fahrt-ID"]))
        for spans in groups.values():
            spans.sort()
            pairs |= {(key, a[1], b[1]) for a, b in zip(spans, spans[1:]) if a[1] not in typed and b[1] not in typed}
    check(len(g_rows) == len(pairs), "G: one row per consecutive completed pair (vehicle and driver), none with a ride typed on a note",
          f"{len(g_rows)} rows, {len(pairs)} pairs")
    check(not any(r["Fahrt-ID frueher"] in typed or r["Fahrt-ID spaeter"] in typed for r in g_rows),
          "G: no route pair names a ride typed on a note", f"{len(typed)} typed rides")
    status = Counter(r["Status"] for r in g_rows)
    check(set(status) <= STATUSES, "G: only the four statuses", json.dumps(status))
    gap_wrong, fit_wrong = [], []
    for r in g_rows:
        a, b = by_id.get(r["Fahrt-ID frueher"]), by_id.get(r["Fahrt-ID spaeter"])
        if not (a and b):
            gap_wrong.append(r["Fahrt-ID frueher"])
            continue
        gap = round((instant(b["Fahrtbeginn"]) - instant(a["Fahrtende"])).total_seconds())
        if gap != r["Luecke (s)"]:
            gap_wrong.append(r["Fahrt-ID frueher"])
        if r["Status"] == "ROUTE_VERIFIED":
            need = r["Fahrzeit Strasse (s)"] + HANDLING + margin(r["Fahrzeit Strasse (s)"])
            if need != r["Benoetigt (s)"] or gap < need:
                fit_wrong.append(r["Fahrt-ID frueher"])
    check(not gap_wrong, "G: every gap recomputed from A's own times", f"{len(gap_wrong)} differ")
    check(not fit_wrong, "G: every verified pair holds road + 45 s + margin", f"{len(fit_wrong)} do not")
    same_shift_bad = [r for r in g_rows if r["Gleiche Schicht"] == "Ja" and r["Status"] in ("ROUTE_CONFLICT", "UNVERIFIABLE")]
    check(not same_shift_bad, "G: no conflict and no unverifiable pair inside a shift", f"{len(same_shift_bad)}")
    open_pairs = status.get("ROUTE_CONFLICT", 0) + status.get("UNVERIFIABLE", 0) + status.get("ESTIMATE_ONLY", 0)
    check(not (open_pairs and verdict == "VALIDATED_FOR_EXPORT"), "F: not VALIDATED while a pair is open",
          f"{open_pairs} open pairs, verdict {verdict}")

    # ── L: the empty drives ──────────────────────────────────────────────────
    _, legs = table(ops, "L Leerfahrten")
    leg_status = Counter(r["Pruefstatus"] for r in legs)
    check(set(leg_status) <= STATUSES, "L: only the four statuses", json.dumps(leg_status))
    check({(r["Art"], r["Bezeichnung"], r["Datenart"]) for r in legs} == {("REPOSITIONING", "LEERFAHRT", "SIMULATED")},
          "L: every record is a simulated REPOSITIONING / LEERFAHRT", f"{len(legs)} legs")
    check({r["Lauf-ID"] for r in legs} == {source.get("Lauf-ID")}, "L: one run id, the source sheet's")
    orphan, owner_wrong, leg_bad = [], [], []
    returns_home = source.get("Rueckkehr zum Betriebssitz am Schichtende")
    base_point = (source.get("Betriebssitz Breite"), source.get("Betriebssitz Laenge"))
    # The leg that runs to the base before a typed ride carries the return purpose and the typed ride as its next ride: it is
    # a boundary leg, not the shift's return home.
    home_legs = [leg for leg in legs if leg["Zweck"] == RETURN_PURPOSE and leg["Fahrt-ID nachher"] not in typed]
    boundary = [leg for leg in legs if leg["Zweck"] == RETURN_PURPOSE and leg["Fahrt-ID nachher"] in typed]
    bad_boundary = []
    for leg in boundary:
        prev = by_id.get(leg["Fahrt-ID vorher"]) if leg["Fahrt-ID vorher"] else None
        if not prev or leg["Von"] != prev["Zielort"] or (leg["Nach Breite"], leg["Nach Laenge"]) != base_point:
            bad_boundary.append(leg["Leerfahrt-ID"])
    check(not bad_boundary, "L: a leg before a typed ride runs from the previous ride to the base, never to the typed address",
          f"{len(boundary)} legs, {len(bad_boundary)} differ")
    for leg in home_legs:
        prev = by_id.get(leg["Fahrt-ID vorher"]) if leg["Fahrt-ID vorher"] else None
        if not prev or prev["Status"] != "abgeschlossen":
            orphan.append(leg["Leerfahrt-ID"])
            continue
        if (prev["Kennzeichen"], prev["Fahrer-ID"], prev["Schicht"]) != (leg["Kennzeichen"], leg["Fahrer-ID"], leg["Schicht"]):
            owner_wrong.append(leg["Leerfahrt-ID"])
        if leg["Von"] != prev["Zielort"] or (leg["Nach Breite"], leg["Nach Laenge"]) != base_point or leg["Fahrt-ID nachher"]:
            leg_bad.append(leg["Leerfahrt-ID"])
        if leg["Pruefstatus"] == "ROUTE_VERIFIED":
            road = leg["Fahrzeit Strasse (s)"]
            need = road + margin(road)
            arrive, depart = instant(leg["Ankunft"]), instant(leg["Abfahrt"])
            if need != leg["Benoetigt (s)"] or leg["Verfuegbar (s)"] < need or not (arrive and depart) \
                    or round((arrive - depart).total_seconds()) != road or depart != instant(prev["Fahrtende"]):
                leg_bad.append(leg["Leerfahrt-ID"])
    check(returns_home in ("Ja", "Nein"), "I: says whether shifts return to the base", str(returns_home))
    last_ride = {}
    for r in done:
        if r["Schicht"] not in last_ride or instant(r["Fahrtbeginn"]) > instant(last_ride[r["Schicht"]]["Fahrtbeginn"]):
            last_ride[r["Schicht"]] = r
    home_by_shift = Counter(leg["Schicht"] for leg in home_legs)
    part_one = {r["Schicht"] for r in planned if r["Teil"] == 1}
    # A shift whose last ride is typed has no return leg: the car is where the office's ride ended, which nobody measured.
    last_ride_untyped = {s: r for s, r in last_ride.items() if r["Fahrt-ID"] not in typed}
    if returns_home == "Ja":
        missing = [s for s in last_ride_untyped if home_by_shift.get(s, 0) != 1]
        wrong_start = [leg["Leerfahrt-ID"] for leg in home_legs if leg["Fahrt-ID vorher"] != last_ride.get(leg["Schicht"], {}).get("Fahrt-ID")]
        check(not missing, "L: every shift with a completed ride returns to the base exactly once", f"{len(missing)} of {len(last_ride_untyped)} do not")
        check(not wrong_start, "L: every return starts at its shift's last completed ride", f"{len(wrong_start)} do not")
    else:
        extra = [leg for leg in home_legs if leg["Schicht"] not in part_one]
        check(not extra and all(home_by_shift.get(s, 0) <= 1 for s in part_one),
              "L: in a month that does not return, only a part 1 returns to the base (for its break), once",
              f"{len(home_legs)} returns, {len(extra)} outside a part 1")
    for leg in legs:
        if leg["Zweck"] == RETURN_PURPOSE:
            continue
        nxt = by_id.get(leg["Fahrt-ID nachher"])
        if not nxt or nxt["Status"] != "abgeschlossen":
            orphan.append(leg["Leerfahrt-ID"])
            continue
        if (nxt["Kennzeichen"], nxt["Fahrer-ID"], nxt["Schicht"]) != (leg["Kennzeichen"], leg["Fahrer-ID"], leg["Schicht"]):
            owner_wrong.append(leg["Leerfahrt-ID"])
        if leg["Zweck"] != "Zielort zum Warteplatz" and leg["Nach"] != nxt["Abholort"]:
            leg_bad.append(leg["Leerfahrt-ID"])
        prev = by_id.get(leg["Fahrt-ID vorher"]) if leg["Fahrt-ID vorher"] else None
        if leg["Zweck"] in ("Zielort zum Warteplatz",) and (not prev or leg["Von"] != prev["Zielort"]):
            leg_bad.append(leg["Leerfahrt-ID"])
        if leg["Pruefstatus"] == "ROUTE_VERIFIED":
            road = leg["Fahrzeit Strasse (s)"]
            handling = 0 if leg["Zweck"] == "Zielort zum Warteplatz" else HANDLING
            need = road + handling + margin(road)
            arrive = instant(leg["Ankunft"])
            depart = instant(leg["Abfahrt"])
            if need != leg["Benoetigt (s)"] or leg["Verfuegbar (s)"] < need or not (arrive and depart) \
                    or round((arrive - depart).total_seconds()) != road:
                leg_bad.append(leg["Leerfahrt-ID"])
    check(not orphan, "L: every leg ends at a completed ride of A", f"{len(orphan)} do not")
    check(not owner_wrong, "L: every leg carries its ride's vehicle, driver and shift", f"{len(owner_wrong)} differ")
    check(not leg_bad, "L: every verified leg's places, arrival and margin re-derive and fit", f"{len(set(leg_bad))} do not")
    with_road = [r for r in legs if r["Fahrzeit Strasse (s)"] not in (None, "")]
    preferred = [r for r in with_road if r["Im Wunschfenster 2-5 min"] == "Ja"]
    check.info(f"{len(preferred)} of {len(with_road)} legs with a route are 2-5 minutes; "
               f"longest {max((r['Fahrzeit Strasse (s)'] for r in with_road), default=0)} s; "
               f"{sum(float(r['Strecke (km)'] or 0) for r in with_road):.1f} empty km")

    summary = {
        "report": report_path, "operational": ops_path, "verdict": verdict, "runId": source.get("Lauf-ID"),
        "rides": len(rides), "completed": len(done), "cancelled": len(cancelled),
        "fareCents": fare, "tipCents": tips, "cancellationFeeCents": storno,
        "routeChecks": len(g_rows), "routeStatuses": dict(status), "legs": len(legs), "legStatuses": dict(leg_status),
        "shifts": len(accepted), "days": len(days), "zeroRideDays": len(zero),
    }
    return check, summary


def gross_cents(net, bp):
    # Umsatz / (1 - r) in integer cents, half away from zero, as grossUpCents (grossUp.ts) computes it;
    # a negative Umsatz keeps its sign. Integer arithmetic only: a float division would round some ties wrong.
    denominator = 10_000 - bp
    quotient, remainder = divmod(abs(net) * 10_000, denominator)
    gross = quotient + 1 if 2 * remainder >= denominator else quotient
    return -gross if net < 0 else gross


def verify_closing(path):
    check = Checks()
    book = load_workbook(path, read_only=False)
    check(book.sheetnames == CLOSING_SHEETS, "closing: sheets and their order", " | ".join(book.sheetnames))
    for name in CLOSING_SHEETS[:-1]:
        rows = list(book[name].iter_rows(values_only=True))
        bad = [i + 2 for i, r in enumerate(rows[1:]) if r[0] not in CLOSING_LABELS]
        check(rows[0][0] == "Kennzeichnung" and not bad, f"closing: a source label on every row of {name}",
              f"{len(rows) - 1} rows, {json.dumps(Counter(r[0] for r in rows[1:]))}")
    formulas = sum(1 for ws in book.worksheets for row in ws.iter_rows() for c in row if c.data_type == "f")
    check(formulas == 0, "closing: no formula anywhere", f"{formulas} formula cells")
    _, info = table(book, "Pruefung und Herkunft")
    facts = {r["Angabe"]: r["Wert"] for r in info}
    seconds = second_share(book)
    check(not seconds, "closing: no second share row on the simulated fares, only D1's on the imported umsatz", "; ".join(seconds[:6]) or "none")

    _, rides = table(book, "Fahrtenbuch")
    statuses = Counter(r["Status"] for r in rides)
    check(set(statuses) <= {"abgeschlossen", "storniert"}, "1: only completed and cancelled rides, no declined order", json.dumps(statuses))
    real = [r for r in rides if r["Kennzeichnung"] == "IMPORTIERT"]
    check(all(r["Finanzstatus"] == "wie importiert, unveraendert" for r in real), "1: every real trip as imported", f"{len(real)} real trips")
    ids = [r["Fahrt-ID"] for r in rides]
    check(len(set(ids)) == len(ids), "1: every Fahrt-ID unique", f"{len(ids)} rides")
    real_days = {(r["Fahrer-ID"], r["Betriebstag"]) for r in real}
    over = [r["Fahrt-ID"] for r in rides if r["Kennzeichnung"] == "SIMULIERT" and (r["Fahrer-ID"], r["Betriebstag"]) in real_days]
    check(not over, "1: no simulated ride on a driver-day that holds real trips", f"{len(over)} rides")

    _, days = table(book, "Kalendermonat")
    total = days[-1] if days else {}
    check(total.get("Datum") == "Summe", "6: the last row is the total")
    month_days = [r for r in days if isinstance(r.get("Datum"), str) and r["Datum"][:4].isdigit()]
    chosen = chosen_days(facts.get("Zeitraum"))
    # A range report names its weeks after the chosen days, never after the month.
    week_scope, across_label = (("Woche im Zeitraum", "Woche ueber die Zeitraumgrenze") if chosen
                                else ("Woche im Monat", "Woche ueber die Monatsgrenze"))
    if month_days:
        check([r["Datum"] for r in month_days] == expected_dates(month_days[0]["Datum"], chosen),
              "6: one row per calendar day, none missing", f"{len(month_days)} days")
    sim = sum(cents(r["Fahrpreis (EUR)"]) for r in rides if r["Kennzeichnung"] == "SIMULIERT" and r["Status"] == "abgeschlossen")
    check(sim == cents(total.get("Fahrpreise simuliert (EUR)")), "1 = 6: simulated fares", f"{sim / 100:.2f} EUR")
    if all(isinstance(r["Fahrpreis (EUR)"], (int, float)) for r in real):
        actual = sum(cents(r["Fahrpreis (EUR)"]) for r in real if r["Status"] == "abgeschlossen")
        check(actual == cents(total.get("Fahrpreise echt (EUR, importiert)")), "1 = 6: real fares", f"{actual / 100:.2f} EUR")
    else:
        check.info("1 = 6: a real fare is unreadable, the real total is not compared")
    for col in [c for c in total if c and c not in ("Kennzeichnung", "Datum", "Wochentag", "Tag ohne Aktivitaet") and isinstance(total[c], (int, float))]:
        parts = [r[col] for r in days[:-1] if isinstance(r.get(col), (int, float))]
        step = 1 if "(EUR" not in col else 100
        check(round(sum(parts) * step) == round(total[col] * step), f"6: the total of {col} is the sum of its rows")

    _, uber = table(book, "Uber Tagesabgleich")
    read = facts.get("Pruefsumme Uber-Zahlen") != "nicht gelesen"
    counted_rows = [r for r in uber if r["Zeilenart"] in ("Tag", week_scope)]
    if read:
        umsatz = sum(cents(r["Umsatz (EUR, importiert)"]) for r in counted_rows if isinstance(r["Umsatz (EUR, importiert)"], (int, float)))
        check(umsatz == cents(total.get("Umsatz importiert (EUR)")), "4 = 6: Uber turnover inside the month", f"{umsatz / 100:.2f} EUR")
    else:
        check(all(r["Umsatz (EUR, importiert)"] == "nicht gelesen" for r in counted_rows),
              "4: Uber not read, and no row pretends a figure")
    # The gap (D1, 27.11.2026) is shown, never closed: Umsatz minus simulated and real fares, on every day with figures.
    # In a grossed-up month (4.12.0) the fares are gross, so the gap sets them against Umsatz / (1 - r), each day rounded on its own.
    net_header = "Differenz Umsatz - Fahrpreise (EUR, angezeigt, nicht ausgeglichen)"
    gross_header = "Differenz Umsatz brutto - Fahrpreise (EUR, angezeigt, nicht ausgeglichen)"
    present = [h for h in (net_header, gross_header) if h in (uber[0] if uber else {})]
    gross_rate = facts.get("Uber-Provision r (%)")
    gap_header = present[0] if len(present) == 1 else None
    gross_ok = gap_header != gross_header or isinstance(gross_rate, (int, float))
    bp = round(gross_rate * 100) if gap_header == gross_header and gross_ok else None

    def against(umsatz):
        return cents(umsatz) if bp is None else gross_cents(cents(umsatz), bp)

    gap_rows = [r for r in uber if gap_header and r["Zeilenart"] == "Tag" and isinstance(r.get(gap_header), (int, float))]
    wrong_gap = [r for r in gap_rows if gross_ok and cents(r[gap_header]) != against(r["Umsatz (EUR, importiert)"])
                 - cents(r["Simulierte Fahrpreise (EUR, nicht tatsaechlich)"])
                 - (0 if r["Echte Fahrpreise (EUR, importiert)"] in ("", None) else cents(r["Echte Fahrpreise (EUR, importiert)"]))]
    check(gap_header is not None and gross_ok and not wrong_gap,
          "4: the gap is Umsatz (gross in a grossed-up month) minus simulated and real fares",
          f"{'gross' if bp is not None else 'net'}, {len(gap_rows)} days, {len(wrong_gap)} wrong")
    check_closing_tips(check, book, rides, uber, week_scope)
    across = [r for r in uber if str(r["Zeilenart"]).startswith(across_label)]
    check(all(r["Status"] == "INCOMPLETE" for r in across), "4: a week across the month boundary stays INCOMPLETE", f"{len(across)} weeks")
    failed = [r for r in uber if r["Status"] == "FAILED"]
    open_rows = [r for r in uber if r["Status"] in ("FAILED", "INCOMPLETE")]
    status = facts.get("Finanzabgleich mit Uber (getrennt vom Exportstatus)")
    check(not open_rows or status in ("INCOMPLETE", "FAILED"), "7: the financial status is not settled while a row of 4 is open",
          f"{len(open_rows)} open rows, status {status}")
    check(not failed or status == "FAILED", "7: a FAILED row of 4 fails the financial status", f"{len(failed)}")
    # RECONCILED exists since D1 (27.11.2026): the month may read it only when every row of 4 does.
    statuses = ("RECONCILED", "CONFIGURATION_REQUIRED", "INCOMPLETE", "FAILED")
    check(status in statuses and all(r["Status"] in statuses for r in uber), "7: every status is one of the four", str(status))
    unsettled = [r for r in uber if r["Status"] != "RECONCILED"]
    check(status != "RECONCILED" or not unsettled, "7: RECONCILED only when every row of 4 is",
          f"{len(unsettled)} rows not reconciled, status {status}")

    _, vehicles = table(book, "Fahrzeuge und Leerfahrten")
    legs = defaultdict(list)
    for r in vehicles:
        if r["Zeilenart"] == "Leerfahrt":
            legs[r["Schicht-ID"]].append(r)
    shifts = [r for r in vehicles if r["Zeilenart"] == "Schicht"]
    km_wrong = [s["Schicht-ID"] for s in shifts if isinstance(s["Leer-km"], (int, float))
                and cents(s["Leer-km"]) != sum(cents(r["Leer-km"]) for r in legs[s["Schicht-ID"]])]
    check(not km_wrong, "5: every shift's empty km is the sum of its drives", f"{len(km_wrong)} of {len(shifts)} differ")
    _, shift_rows = table(book, "Fahrerschichten")
    check(len(shift_rows) == len(shifts), "2 = 5: one row per shift in both", f"{len(shift_rows)} / {len(shifts)}")
    returns_home = facts.get("Rueckkehr zum Betriebssitz am Schichtende")
    base = (facts.get("Betriebssitz Breite"), facts.get("Betriebssitz Laenge"))
    home = [r for r in vehicles if r["Zweck"] == "Rueckkehr zum Betriebssitz"]
    check(returns_home in ("Ja", "Nein"), "7: says whether shifts return to the base", str(returns_home))
    with_rides = {r["Schicht"] for r in rides if r["Kennzeichnung"] == "SIMULIERT" and r["Status"] == "abgeschlossen"}
    if returns_home == "Ja":
        per_shift = Counter(r["Schicht-ID"] for r in home)
        missing = [s for s in with_rides if per_shift.get(s, 0) != 1]
        check(not missing, "5: every shift with a completed ride returns to the base exactly once", f"{len(missing)} of {len(with_rides)} do not")
        off_base = [r["Leerfahrt-ID"] for r in home if (r["Ziel Breite"], r["Ziel Laenge"]) != base]
        check(not off_base, "5: every return ends at the base of sheet 7", f"{len(off_base)} do not")
        last = {s: max(rs, key=lambda r: instant(r["Abfahrt"]) or instant("1970-01-01 00:00:00")) for s, rs in legs.items()}
        not_last = [r["Leerfahrt-ID"] for r in home if last[r["Schicht-ID"]]["Leerfahrt-ID"] != r["Leerfahrt-ID"]]
        check(not not_last, "5: the return is the shift's last drive", f"{len(not_last)} are not")
    else:
        part_one = {r["Schicht-ID"] for r in shift_rows if r.get("Teil") == 1}
        extra = [r for r in home if r["Schicht-ID"] not in part_one]
        check(not extra, "5: in a month that does not return, only a part 1 returns to the base", f"{len(home)} returns, {len(extra)} outside a part 1")

    header, _ = table(book, "Lohn und Arbeitszeit")
    loose = [h for h in header if h and any(w in h for w in ("Lohn", "Gehalt", "Provision")) and "EUR" in h
             and not any(w in h for w in ("Konfiguration", "simuliert", "nicht gebucht"))]
    check(not loose, "3: every pay figure says configuration, simulated, or computed and not booked", "; ".join(loose))

    verdict = str(facts.get("Exportstatus") or "").split(" - ")[0]
    named = next((v for v in VERDICTS if v in Path(path).name), None)
    check(verdict in VERDICTS and verdict == named, "7 = file name: the export verdict", f"{verdict} / {named}")
    estimate = facts.get("Routing") == "nur Schaetzung"
    check(estimate == ("ESTIMATE_ONLY" in Path(path).name), "7 = file name: an estimate says so in the name")
    summary = {
        "closing": path, "verdict": verdict, "financialStatus": status, "rides": len(rides), "realTrips": len(real),
        "shifts": len(shifts), "returns": len(home), "days": len(month_days),
    }
    return check, summary


def main(argv):
    # The console's code page is not UTF-8 everywhere (Windows: cp1252, cp1256); the report is German.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if len(argv) == 2 and argv[1] == "--cents":
        print(json.dumps([cents(v) for v in json.load(sys.stdin)]))
        return 0
    if len(argv) == 2 and argv[1] == "--gross":
        print(json.dumps([gross_cents(net, bp) for net, bp in json.load(sys.stdin)]))
        return 0
    if len(argv) == 2 and "Monatsabschluss" in Path(argv[1]).name:
        check, summary = verify_closing(argv[1])
    elif len(argv) == 3:
        check, summary = verify(argv[1], argv[2])
    else:
        print(__doc__)
        return 2
    print("\n".join(check.lines))
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    print("VERIFY FAILED: " + "; ".join(check.failures) if check.failures else "VERIFY OK")
    return 1 if check.failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
