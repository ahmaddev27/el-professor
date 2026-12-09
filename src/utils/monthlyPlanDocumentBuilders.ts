/**
 * The three document builders of §10–§12, wired to screen 4's contract.
 *
 * The four pieces were built in parallel and could not import one another, so
 * `MonthlyPlanDocumentsStep` declared `MonthlyPlanDocumentBuilder` and shipped an
 * empty map — which renders nothing. This file is the join, and it is the only
 * place that knows both sides.
 *
 * ## What it does, and the one thing it must never do
 *
 * Each builder declared its **own** input type, and none of them is
 * `StoredMonthlyPlan`: the Stundennachweis wants the four tables in camelCase,
 * the payroll summary wants per-driver hour buckets in seconds, and the
 * Fahrtenbuch wants the *imported* rows, which are not part of a plan at all. So
 * this file renames fields, projects shapes and performs one database read.
 *
 * **It computes no figure.** Not one hour, not one total, not one minute is added
 * up here; every number reaches a document from the builder that owns it, and the
 * few strings written below are a builder's own formatter applied to a builder's
 * own value. That rule is §12's acceptance criterion 22 — the three documents'
 * totals must come from the same plan — and this product already carries the
 * counter-example twice over: two independent Stundennachweis builders that
 * disagree about holiday hours, the 30-minute minimum and the midnight split, and
 * one component whose toolbar total excludes the gap between merged shifts while
 * its own PDF includes it, so the two disagree for 92.5 % of driver-days. An
 * adapter that "helpfully" summed a column would be the third source.
 *
 * The payroll summary used to be the exception: it had its own hour map, cut at
 * 06:00–20:00, and so disagreed with the Stundennachweis it summarised. It is now
 * the monthly hours summary, which reads the Stundennachweis set's own totals and
 * worked days and computes nothing (`hoursSummary/monthlyHoursSummary.ts`). */

import { SIMULATED_NOTICE, simulatedFileName } from './simulatedRides/marker';
import {
  monthlyPlanFileName,
  PROPOSAL_NOTICE,
  type DocumentPreview,
  type DocumentPreviewSection,
  type DocumentSubject,
  type MonthlyPlanDocumentBuilder,
  type MonthlyPlanDocumentBuilders,
  type MonthlyPlanDocumentRequest,
  type MonthlyPlanFile,
  type StoredMonthlyPlan,
} from './monthlyPlanDocuments';

import {
  buildMonthlyPlanStundennachweise,
  formatPlanHours,
  PLAN_STUNDENNACHWEIS_COLUMNS,
  type MonthlyPlanStundennachweis,
  type MonthlyPlanStundennachweisSet,
  type PlanDayHours,
  type StoredMonthlyPlan as SnPlan,
} from './monthlyPlanStundennachweis';

import {
  loadPlannedFahrtenbuch,
  buildPlannedFahrtenbuchWorkbook,
  MonthlyPlanFahrtenbuchBlockedError,
  type MonthlyPlanForExport,
  type PlannedFahrtenbuchSheet,
} from './monthlyPlanFahrtenbuchExport';

import {
  buildMonthlyHoursSummary,
  splitPlanSheets,
} from './hoursSummary/monthlyHoursSummary';

/** How many Von/Bis pairs the form has. `displayShifts` is already capped at it. */
const SHIFT_COLUMN_PAIRS = 3;

/** An empty preview cell. The screen renders null as blank and derives nothing. */
const EMPTY = null;

/**
 * Hours inside a sentence, where a blank is a hole rather than an empty cell.
 *
 * `formatPlanHours` answers `''` for zero on purpose: a Stundennachweis's
 * columns stay blank on an unworked day instead of printing `0,00` thirty times.
 * That is right for a cell and wrong for prose, so the sentence says `0,00`.
 */
function hoursInSentence(minutes: number): string {
  return formatPlanHours(minutes) || '0,00';
}

/**
 * `YYYY-MM-DD` as `DD.MM.YYYY`.
 *
 * A re-ordering of the builder's own `dateKey`, never a `Date` and never a
 * locale call: parsing the key into a `Date` and formatting it back would put a
 * timezone between the plan and the sheet, which is the class of defect the whole
 * engine is built to avoid. A key that is not three parts is printed as it came.
 */
function germanDay(dateKey: string): string {
  const parts = dateKey.split('-');
  if (parts.length !== 3) return dateKey;
  return `${parts[2]}.${parts[1]}.${parts[0]}`;
}

/** The generation line, as a document header carries it. */
function generatedLine(at: Date): string {
  return `Erzeugt am ${germanDay(
    `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`,
  )}`;
}

// ── The projection into each builder's own vocabulary ────────────────────────

/**
 * `StoredMonthlyPlan` in the Stundennachweis module's camelCase.
 *
 * A rename and nothing else — every field on the right is the column on the
 * left. `personalnummer` is not a column of `monthly_plan_drivers` (the §13
 * snapshot stores §4's planning values and the name): the screen reads it from
 * the driver file and hands it in, and without it the sheet has no Pers.-Nr. line
 * rather than printing an id in its place.
 */
function toStundennachweisPlan(
  plan: StoredMonthlyPlan,
  personalnummerByDriverId?: ReadonlyMap<string, string>,
): SnPlan {
  return {
    year: plan.year,
    month: plan.month,
    status: plan.status,
    simulated: plan.simulated,
    drivers: plan.drivers.map(d => ({
      driverId: d.driver_id,
      driverName: d.driver_name,
      isOwner: d.is_owner,
      selected: d.selected,
      personalnummer: personalnummerByDriverId?.get(d.driver_id) ?? null,
    })),
    blocks: plan.blocks.map(b => ({
      blockKey: b.block_key,
      carId: b.car_id,
      carIdentifier: b.car_identifier,
      startsAt: b.starts_at,
      endsAt: b.ends_at,
      spanMinutes: b.span_minutes,
      rideMinutes: b.ride_minutes,
      driverId: b.driver_id,
      driverName: b.driver_name,
      trips: b.trips.map(t => ({
        tripId: t.trip_id,
        startsAt: t.starts_at,
        endsAt: t.ends_at,
        minutes: t.minutes,
      })),
    })),
  };
}

/** The plan as the Fahrtenbuch loader takes it. A saved plan has an id; see below. */
function toExportPlan(plan: StoredMonthlyPlan): MonthlyPlanForExport {
  if (!plan.id) {
    throw new Error(
      'Das geplante Fahrtenbuch wird aus den Originaldaten des Imports gebaut. '
      + 'Dazu muss die Planung gespeichert sein.',
    );
  }
  return {
    id: plan.id,
    company_id: plan.company_id,
    year: plan.year,
    month: plan.month,
    status: plan.status,
    switch_minutes: plan.switch_minutes,
    generation: plan.generation,
    import_id: plan.import_id,
  };
}

// ── §11 — a Stundennachweis per driver ──────────────────────────────────────

function stundennachweisSet(
  plan: StoredMonthlyPlan,
  generatedAt: Date,
  personalnummerByDriverId?: ReadonlyMap<string, string>,
): MonthlyPlanStundennachweisSet {
  return buildMonthlyPlanStundennachweise(toStundennachweisPlan(plan, personalnummerByDriverId), { generatedAt });
}

/**
 * The document for one driver, or the first exportable one when the screen has
 * not chosen yet.
 *
 * A driver the builder marked unexportable is **not** returned: its figures
 * carry a blocking problem, and the builder's own rule is that such a document is
 * neither shown nor exported. Throwing here is what the screen turns into a named
 * refusal, and it is also what withholds the download button.
 */
function stundennachweisFor(
  set: MonthlyPlanStundennachweisSet,
  subjectId: string | undefined,
): MonthlyPlanStundennachweis {
  if (set.withheld) {
    throw new Error(
      set.problems.map(p => p.detail).join(' ')
      || 'Die Daten dieser Planung sind unvollständig; es wird kein Dokument erzeugt.',
    );
  }
  const sheet = subjectId
    ? set.drivers.find(d => d.driverId === subjectId)
    : set.drivers[0];
  if (!sheet) {
    throw new Error('Für diesen Fahrer enthält die Planung keinen Block.');
  }
  if (!sheet.exportable) {
    throw new Error(
      sheet.problems.filter(p => p.blocking).map(p => p.detail).join(' ')
      || 'Die Zahlen dieses Fahrers sind unvollständig; das Dokument wird zurückgehalten.',
    );
  }
  return sheet;
}

/**
 * One row of the form, in the form's own column order: the date, the weekday,
 * three Von/Bis pairs, then the six Lohnart columns.
 *
 * Every hour cell is `formatPlanHours` applied to the builder's own minute
 * figure — the builder exports that function precisely so the preview and the
 * PDF print one unit, since the two older builders disagree there and a column
 * printed in two units cannot be added up by the accountant reading it.
 */
function stundennachweisRow(day: PlanDayHours, index: number): {
  id: string;
  cells: (string | null)[];
} {
  const cells: (string | null)[] = [germanDay(day.dateKey), day.weekday];

  for (let i = 0; i < SHIFT_COLUMN_PAIRS; i++) {
    const shift = day.displayShifts[i];
    cells.push(shift ? shift.startLabel : EMPTY, shift ? shift.endLabel : EMPTY);
  }

  // Minutes per column, in `PLAN_STUNDENNACHWEIS_COLUMNS`' order. The keys the
  // day carries are the totals' keys, so this map and the totals row below can
  // never fall out of step.
  const minutes: Record<string, number> = {
    grundlohn: day.workedMinutes,
    nachtarbeit: day.nachtarbeitMinutes,
    nachtarbeit04: day.nacht0bis4Minutes,
    sonntag: day.sonntagMinutes,
    feiertag: day.feiertagMinutes,
    weihnachten: day.weihnachtenMinutes,
  };
  for (const column of PLAN_STUNDENNACHWEIS_COLUMNS) {
    cells.push(formatPlanHours(minutes[column.key] ?? 0) || EMPTY);
  }

  return { id: `${day.dateKey}:${index}`, cells };
}

function stundennachweisSection(sheet: MonthlyPlanStundennachweis): DocumentPreviewSection {
  const columns = [
    { header: 'Datum' },
    { header: 'Tag' },
    ...Array.from({ length: SHIFT_COLUMN_PAIRS }).flatMap((_, i) => [
      { header: `Von ${i + 1}` },
      { header: `Bis ${i + 1}` },
    ]),
    ...PLAN_STUNDENNACHWEIS_COLUMNS.map(c => ({ header: c.label, numeric: true })),
  ];

  // The totals row: the builder's own `totals`, in minutes, through the builder's
  // own formatter. `samstag` has no column on the form and is not shown, exactly
  // as the builder notes — it is computed, and the form has no place for it.
  const totalMinutes: Record<string, number> = {
    grundlohn: sheet.totals.grundlohn,
    nachtarbeit: sheet.totals.nachtarbeit,
    nachtarbeit04: sheet.totals.nacht04,
    sonntag: sheet.totals.sonntag,
    feiertag: sheet.totals.feiertag,
    weihnachten: sheet.totals.weihnachten,
  };
  const totals: (string | null)[] = [
    'Summe',
    EMPTY,
    ...Array.from({ length: SHIFT_COLUMN_PAIRS * 2 }, () => EMPTY),
    ...PLAN_STUNDENNACHWEIS_COLUMNS.map(c => formatPlanHours(totalMinutes[c.key] ?? 0) || EMPTY),
  ];

  return {
    caption: sheet.driverName,
    columns,
    rows: sheet.days.map(stundennachweisRow),
    totals,
  };
}

/**
 * The lines below the sheet: the builder's own problem sentences, plus the two
 * facts a reader of a *planned* sheet needs and cannot see in the rows — the
 * periods that fall outside the month, and the days whose periods were merged
 * into three columns.
 *
 * The compression note is required by §11 ("no period above the third is
 * dropped") and by CLAUDE.md's rule that compression is display-only: the Von/Bis
 * columns show fewer pairs than the day has, while every hour column is the
 * uncompressed figure. Saying so is the difference between a merged column and a
 * lost shift.
 */
function stundennachweisFootnotes(
  sheet: MonthlyPlanStundennachweis,
  set: MonthlyPlanStundennachweisSet,
): string[] {
  const notes = sheet.problems.map(p => p.detail);

  // Who is NOT in the picker, said on the document rather than left to be
  // noticed. Filtering a driver out of the list without saying so turns one
  // false claim (an empty sheet) into another (a month with fewer drivers than
  // it has), and §14's rule is that every case appears as a named diagnostic.
  const withoutWork = set.drivers.filter(d => d.assignedBlockCount === 0);
  if (withoutWork.length > 0) {
    notes.push(
      `Für ${withoutWork.length} Fahrer der Planung entsteht kein Stundennachweis, `
      + 'weil ihnen kein Block zugeteilt wurde: '
      + `${withoutWork.map(d => d.driverName).join(', ')}.`,
    );
  }

  const compressed = sheet.days.filter(d => d.compressed).length;
  if (compressed > 0) {
    notes.push(
      `An ${compressed} Tag(en) hat der Fahrer mehr als ${SHIFT_COLUMN_PAIRS} Zeiträume; `
      + 'die Von/Bis-Spalten fassen sie zusammen. Die Stundenspalten enthalten alle Zeiträume.',
    );
  }
  if (sheet.carryOver.length > 0) {
    const minutes = sheet.carryOver.reduce((sum, c) => sum + c.minutes, 0);
    notes.push(
      `${sheet.carryOver.length} Zeitraum/Zeiträume (${formatPlanHours(minutes)} Std.) liegen `
      + 'außerhalb des geplanten Monats und erscheinen nicht in den Zeilen oben.',
    );
  }
  return notes;
}

const stundennachweisBuilder: MonthlyPlanDocumentBuilder = {
  kind: 'stundennachweis',

  /**
   * Who gets a sheet is the builder's answer, not the screen's: deriving the list
   * from the plan's blocks here would let the picker and the documents disagree
   * about who is in the month. A driver whose document is withheld is left out,
   * so the picker never offers a document that cannot be produced.
   *
   * The stamp is irrelevant to the list and a fixed epoch is passed rather than
   * reading a clock, which keeps this function pure and its result stable across
   * renders.
   */
  subjects(plan: StoredMonthlyPlan): DocumentSubject[] {
    const set = stundennachweisSet(plan, new Date(0));
    if (set.withheld) return [];
    // `exportable` answers "are this driver's figures trustworthy", not "does
    // this driver have any". A driver the plan gave no block is exportable by
    // that test and was offered a sheet of 31 empty days with a working
    // download — and **an empty Stundennachweis is a claim that the driver
    // worked no hours**, which is CLAUDE.md's own rule about an empty list and a
    // zero total. Measured on staging: two of six drivers, both excluded for a
    // configuration reason, both with a downloadable PDF.
    return set.drivers
      .filter(d => d.exportable && d.assignedBlockCount > 0)
      .map(d => ({ id: d.driverId, label: d.driverName }));
  },

  preview(request): DocumentPreview {
    const set = stundennachweisSet(request.plan, request.generatedAt);
    const sheet = stundennachweisFor(set, request.subjectId);
    const footnotes = stundennachweisFootnotes(sheet, set);

    return {
      header: [
        PROPOSAL_NOTICE,
        set.noticeLine,
        `${sheet.driverName} · ${set.monthLabel}`,
        // `formatPlanHours` answers an empty string for zero — deliberately, so a
        // sheet's cells stay blank rather than printing `0,00` on every unworked
        // day. In a sentence that reads as a hole: "0 Block/Blöcke · Std.
        // geplant, davon Std. Fahrzeit" is what a driver with no blocks got. A
        // sentence needs a number, so it gets one.
        `${sheet.assignedBlockCount} Block/Blöcke · `
        + `${hoursInSentence(sheet.planBlockMinutes)} Std. geplant, davon `
        + `${hoursInSentence(sheet.planRideMinutes)} Std. Fahrzeit`,
      ],
      sections: [stundennachweisSection(sheet)],
      footnotes: footnotes.length > 0 ? footnotes : undefined,
    };
  },

  async file(request): Promise<MonthlyPlanFile> {
    const set = stundennachweisSet(request.plan, request.generatedAt);
    const sheet = stundennachweisFor(set, request.subjectId);
    // Imported here rather than at the top: the renderer pulls in jsPDF, and the
    // pure half of this feature is tested in the `node` environment the whole
    // suite runs in. `exportData` is exactly what it takes — the builder says so.
    const { getStundennachweisBlob } = await import('./stundennachweisPdfExport');
    return { filename: `${sheet.filename}.pdf`, blob: getStundennachweisBlob(sheet.exportData) };
  },
};

// ── §10 — the planned Fahrtenbuch ───────────────────────────────────────────

/**
 * The Fahrtenbuch is the one document with a `load` step, and the reason is what
 * the document *is*: the imported sheet with the driver column overlaid. Its
 * headers are the import's own (`source_columns_json`) and every cell but the
 * driver is `raw_data_json` verbatim — which is the property that makes the
 * export trustworthy, and which no projection of a plan can reproduce.
 */
const fahrtenbuchBuilder: MonthlyPlanDocumentBuilder = {
  kind: 'fahrtenbuch',

  /**
   * `async`, and that is load-bearing rather than a style choice.
   *
   * `toExportPlan` throws for a plan that was never saved, and the screen calls
   * this as `load(...).then(...).catch(...)`. A method typed `Promise<T>` that
   * throws **synchronously** escapes that `.catch` altogether: the effect dies,
   * the tab stays on its loading notice for ever, and the failure surfaces as an
   * unhandled rejection in the console instead of as the sentence above. `async`
   * turns every throw in the body into the rejection the caller is written
   * against. The test for the unsaved plan is what found this.
   */
  async load(request): Promise<PlannedFahrtenbuchSheet> {
    return loadPlannedFahrtenbuch(toExportPlan(request.plan), {
      generatedAt: request.generatedAt,
    });
  },

  preview(request, loaded): DocumentPreview {
    const sheet = expectSheet(loaded);
    const c = sheet.completeness;

    // The banner row and the header row are the sheet's rows 1 and 2; the table
    // renders the data rows, whose header is row 2 and whose cells are the
    // imported values. `sheet.rows` and `sheet.sheetRows` hold the same cells —
    // the typed one is read, so a null is a blank and not the text "null".
    const rows = sheet.rows.map(row => ({
      id: row.tripId,
      cells: row.cells.map(cell =>
        cell === null || cell === '' ? EMPTY : typeof cell === 'string' ? cell : String(cell),
      ),
    }));

    const footnotes = [
      `${c.plannedRows} von ${c.totalRows} Zeilen tragen den geplanten Fahrer in der Spalte `
      + `„${c.driverColumn}“. Alle übrigen Spalten sind unverändert aus dem Import übernommen.`,
    ];
    if (c.keptOriginalRows > 0) {
      footnotes.push(
        `${c.keptOriginalRows} Zeile(n) behalten den importierten Fahrer: `
        + `${c.canceledRows} storniert, ${c.notInPlanRows} nicht in der Planung, `
        + `${c.unassignedBlockRows} in einem Block ohne Fahrer.`,
      );
    }
    if (c.canceledInPlanRows > 0) {
      footnotes.push(
        `${c.canceledInPlanRows} stornierte Fahrt(en) liegen in einem Block dieser Planung. `
        + 'Ihr Fahrer wird nicht ersetzt. Prüfen Sie, ob Planung und Import zum selben Monat gehören.',
      );
    }

    return {
      header: [PROPOSAL_NOTICE, sheet.banner, generatedLine(request.generatedAt)],
      sections: [{ columns: sheet.headers.map(h => ({ header: h })), rows }],
      footnotes,
    };
  },

  // The request is unused on purpose: everything this document says, the
  // generation date included, is already in the sheet `load` built from it.
  async file(_request, loaded): Promise<MonthlyPlanFile> {
    const sheet = expectSheet(loaded);
    const workbook = buildPlannedFahrtenbuchWorkbook(sheet);
    // `xlsx`, not `exceljs`: this document has to reproduce the imported sheet,
    // and the statutory writers stay on the library they were verified with.
    const XLSX = await import('xlsx');
    const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
    return {
      filename: `${sheet.fileName}.xlsx`,
      blob: new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
    };
  },
};

/**
 * The loaded sheet, or a refusal.
 *
 * A screen that called `preview` before `load` finished would otherwise render an
 * empty Fahrtenbuch, and an empty Fahrtenbuch is a claim that the month had no
 * rides. The message is the loader's own where it has one, so a missing import
 * still explains itself in the words §10 wrote for it.
 */
function expectSheet(loaded: unknown): PlannedFahrtenbuchSheet {
  if (loaded == null) {
    throw new Error('Die Originaldaten des Imports sind noch nicht geladen.');
  }
  if (loaded instanceof MonthlyPlanFahrtenbuchBlockedError) throw loaded;
  return loaded as PlannedFahrtenbuchSheet;
}

// ── §12 — the monthly hours summary ────────────────────────────────────────

/**
 * One page for the Lohnabrechnung: every driver's hours, from the very set
 * `stundennachweisBuilder` renders (same function, same plan, same clock), so a
 * row here is the total line of that driver's sheet. Nothing is computed in this
 * file; see `hoursSummary/monthlyHoursSummary.ts` for the one-source rule.
 */
function hoursSummaryOf(request: MonthlyPlanDocumentRequest) {
  const set = stundennachweisSet(request.plan, request.generatedAt, request.personalnummerByDriverId);
  if (set.withheld) {
    throw new Error(
      set.problems.map(p => p.detail).join(' ')
      || 'Die Daten dieser Planung sind unvollständig; es wird kein Dokument erzeugt.',
    );
  }
  const { sheets, withheld } = splitPlanSheets(set.drivers);
  return buildMonthlyHoursSummary({
    year: set.year,
    month: set.month,
    companyName: request.companyName ?? '',
    generatedAt: request.generatedAt,
    sheets,
    withheld,
    personalnummerByDriverId: request.personalnummerByDriverId ?? new Map(),
    provenance: { kind: 'planung', simulated: request.plan.simulated === true },
  });
}

const payrollBuilder: MonthlyPlanDocumentBuilder = {
  kind: 'payroll_summary',

  preview(request): DocumentPreview {
    const summary = hoursSummaryOf(request);
    return {
      header: [...summary.noticeLines, summary.title, summary.periodLine],
      sections: [{
        columns: summary.columns.map(c => ({ header: c.header, numeric: c.numeric })),
        rows: [
          ...summary.rows.map(row => ({ id: row.driverId, cells: row.cells.map(c => (c === '' ? EMPTY : c)) })),
        ],
        totals: summary.summe.map(c => (c === '' ? EMPTY : c)),
      }],
      footnotes: [...summary.notIncluded, summary.footerLine],
    };
  },

  async file(request): Promise<MonthlyPlanFile> {
    const summary = hoursSummaryOf(request);
    // Imported here for the reason `stundennachweisBuilder.file` gives: jsPDF.
    const { renderMonthlyHoursSummaryPdf } = await import('./hoursSummary/monthlyHoursSummaryPdf');
    return {
      filename: monthlyPlanFileName('payroll_summary', request.plan, 'pdf'),
      blob: renderMonthlyHoursSummaryPdf(summary),
    };
  },
};

/**
 * Every builder goes through here, so a document built from a simulated plan
 * says so in its preview and in its file name whatever the builder itself does
 * (the content marker is each builder's own: the PDF stamp, the notice line, the
 * notice sheet). The rule is the plan's rides', not a flag.
 */
export function markSimulated(builder: MonthlyPlanDocumentBuilder): MonthlyPlanDocumentBuilder {
  return {
    ...builder,
    preview(request, loaded) {
      const preview = builder.preview(request, loaded);
      return request.plan.simulated ? { ...preview, footnotes: [SIMULATED_NOTICE, ...(preview.footnotes ?? [])] } : preview;
    },
    async file(request, loaded) {
      const file = await builder.file(request, loaded);
      return request.plan.simulated ? { ...file, filename: simulatedFileName(file.filename) } : file;
    },
  };
}

export const MONTHLY_PLAN_DOCUMENT_BUILDERS: MonthlyPlanDocumentBuilders = {
  stundennachweis: markSimulated(stundennachweisBuilder),
  fahrtenbuch: markSimulated(fahrtenbuchBuilder),
  payroll_summary: markSimulated(payrollBuilder),
};
