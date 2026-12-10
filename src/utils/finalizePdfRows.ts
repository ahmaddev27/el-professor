import { computeLohnartSeconds } from './historicalWorkingHoursCleanEngine';
import { isPublicHoliday } from './germanHolidays';
import { localMidnightMs, nextLocalMidnightMs } from './localDayWindow';
import type { PremiumBucketSeconds } from './premiumRates';
import type { PdfDayRow, PdfTotals } from './stundennachweisPdfExport';

/** One local-day piece of a finalized block, with the engine's buckets classified once. */
export interface FinPiece {
  block_id: string;
  driver_id: string;
  driver_name: string;
  service_date: string;
  block_start_ms: number;
  block_end_ms: number;
  duration_minutes: number;
  premium: PremiumBucketSeconds;
}

export function emptyPremium(): PremiumBucketSeconds {
  return { night25Sec: 0, night40Sec: 0, sundaySec: 0, holidaySec: 0, holiday150Sec: 0 };
}

export function addPremium(into: PremiumBucketSeconds, add: PremiumBucketSeconds): PremiumBucketSeconds {
  into.night25Sec += add.night25Sec; into.night40Sec += add.night40Sec; into.sundaySec += add.sundaySec;
  into.holidaySec += add.holidaySec; into.holiday150Sec += add.holiday150Sec;
  return into;
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * The holiday dates (YYYY-MM-DD) of the Bundesland that a span touches, for the engine's classifier,
 * and the day before the span's start: the engine's Nr. 2 branch asks whether the previous day was a
 * holiday for a span at 00:00 begun earlier. This cannot change money, because that lookup needs
 * `begunAtMs` before that day's midnight and a span never begins before its own start.
 */
export function holidaySetForSpan(startMs: number, endMs: number, bundesland?: string | null): Set<string> {
  const set = new Set<string>();
  const first = localMidnightMs(startMs);
  const prev = localMidnightMs(first - 1);
  if (isPublicHoliday(localDateKey(prev), bundesland)) set.add(localDateKey(prev));
  for (let d = first; d < endMs; d = nextLocalMidnightMs(d)) {
    const key = localDateKey(d);
    if (isPublicHoliday(key, bundesland)) set.add(key);
  }
  return set;
}

/**
 * The engine's buckets of one day piece. `begunAtMs` is the start of the block the piece was cut
 * from, so the midnight rule (§ 3b Abs. 3 EStG) is applied by the classifier and nowhere else.
 */
export function classifyPiece(startMs: number, endMs: number, begunAtMs: number, bundesland?: string | null): PremiumBucketSeconds {
  const r = computeLohnartSeconds(startMs, endMs, holidaySetForSpan(startMs, endMs, bundesland), begunAtMs);
  return { night25Sec: r.night25Sec, night40Sec: r.night40Sec, sundaySec: r.sundaySec, holidaySec: r.holidaySec, holiday150Sec: r.holiday150Sec };
}

// Weekday column of the Stundennachweis PDF — statutory German, never translated.
const WDAY_SHORT = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

function msToHHMM(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function minsToDecStr(m: number): string {
  return (Math.round((m / 60) * 100) / 100).toFixed(2).replace('.', ',');
}

/** Compress to at most three pieces per day, bridging the smallest gap; the buckets are summed. */
function compressToThree(pieces: FinPiece[]): void {
  while (pieces.length > 3) {
    let bestIdx = 0, bestGap = Infinity;
    for (let i = 0; i < pieces.length - 1; i++) {
      const g = pieces[i + 1].block_start_ms - pieces[i].block_end_ms;
      if (g < bestGap) { bestGap = g; bestIdx = i; }
    }
    const a = pieces[bestIdx], b = pieces[bestIdx + 1];
    pieces.splice(bestIdx, 2, {
      ...a,
      block_id: `${a.block_id}+${b.block_id}`,
      block_end_ms: Math.max(a.block_end_ms, b.block_end_ms),
      duration_minutes: a.duration_minutes + b.duration_minutes,
      premium: addPremium({ ...a.premium }, b.premium),
    });
  }
}

/**
 * A piece that runs to local midnight prints its end as `23:59`, the Stundennachweis preview's own
 * convention. Display only — every figure in the row comes from the minutes and buckets.
 */
function endLabel(p: FinPiece): string {
  return p.block_end_ms === nextLocalMidnightMs(localMidnightMs(p.block_start_ms)) ? '23:59' : msToHHMM(p.block_end_ms);
}

/**
 * One driver's PDF rows. A row's five premium columns are the buckets of its pieces (each classified
 * with its own block's start), `isHol` is the Bundesland's holiday table, and Sonntag excludes holiday time.
 */
export function buildDriverDayRows(dateMap: Map<string, FinPiece[]>, bundesland?: string | null): { rows: PdfDayRow[]; totals: PdfTotals } {
  const totals: PdfTotals = { grundlohn: 0, nachtarbeit: 0, nacht04: 0, sonntag: 0, feiertag: 0, weihnachten: 0 };
  const rows: PdfDayRow[] = [];
  for (const [serviceDate, pieces] of dateMap) {
    pieces.sort((a, b) => a.block_start_ms - b.block_start_ms);
    compressToThree(pieces);
    const [sy, sm, sd] = serviceDate.split('-').map(Number);
    const date = new Date(sy, sm - 1, sd);
    const dow = date.getDay();
    const bk = pieces.reduce((acc, p) => addPremium(acc, p.premium), emptyPremium());
    const mins = {
      grund: pieces.reduce((s, p) => s + p.duration_minutes, 0),
      night25: Math.round(bk.night25Sec / 60), night40: Math.round(bk.night40Sec / 60), sunday: Math.round(bk.sundaySec / 60),
      holiday: Math.round(bk.holidaySec / 60), xmas: Math.round(bk.holiday150Sec / 60),
    };
    rows.push({
      date, weekday: WDAY_SHORT[dow], isSat: dow === 6, isSun: dow === 0, isHol: isPublicHoliday(serviceDate, bundesland),
      von1: pieces[0] ? msToHHMM(pieces[0].block_start_ms) : '', bis1: pieces[0] ? endLabel(pieces[0]) : '',
      von2: pieces[1] ? msToHHMM(pieces[1].block_start_ms) : '', bis2: pieces[1] ? endLabel(pieces[1]) : '',
      von3: pieces[2] ? msToHHMM(pieces[2].block_start_ms) : '', bis3: pieces[2] ? endLabel(pieces[2]) : '',
      grundlohn: minsToDecStr(mins.grund), nachtarbeit: minsToDecStr(mins.night25), nachtarbeit04: minsToDecStr(mins.night40),
      sonntag: minsToDecStr(mins.sunday), feiertag: minsToDecStr(mins.holiday), weihnachten: minsToDecStr(mins.xmas),
    });
    totals.grundlohn += mins.grund; totals.nachtarbeit += mins.night25; totals.nacht04 += mins.night40;
    totals.sonntag += mins.sunday; totals.feiertag += mins.holiday; totals.weihnachten += mins.xmas;
  }
  rows.sort((a, b) => a.date.getTime() - b.date.getTime());
  return { rows, totals };
}

/**
 * The Bundesland from a `company_settings` read. A failed read throws, so the operator sees it and no
 * row is built: a Land holiday must never print as 0,00 because the read failed. No row and no error
 * means no state is set, which reads national holidays only (as the preview does).
 */
export function bundeslandFromSettingsRead(
  data: { state?: string | null } | null,
  error: { message?: string } | null,
): string | null {
  if (error) throw new Error(error.message ?? 'company_settings read failed');
  return data?.state ?? null;
}
