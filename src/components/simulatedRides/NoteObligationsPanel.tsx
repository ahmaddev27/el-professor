import { useState } from 'react';
import { Alert, Badge, Button, LtrFigure, formatDate } from '../ui';
import { ltrFigureText } from '../ui/ltrFigureText';
import { useTranslation } from '../../contexts/LanguageContext';
import type { TranslationKey } from '../../i18n';
import { engineText } from '../../i18n/engineMessage';
import { noteTypeLabelKey } from '../../utils/noteTypeLabelKeys';
import type { FullMonthResult } from '../../utils/simulatedRides/fullMonth';
import {
  NOTE_OBLIGATION_CAUSE_TEXT, noteObligationKeys, obligationNeedsAction, realRidesMissWindow, type NoteObligation,
} from '../../utils/simulatedRides/noteObligations';
import { formatStamp } from '../../utils/simulatedRides/time';

/**
 * The notes that must be in the plan, and what became of each (owner,
 * 26.12.2026). Draws `result.noteObligations` and nothing else: the engine
 * decided the outcome and the cause, this only says them in the UI language.
 * Nothing at all when the period has no such note. The ones with something to
 * do come first and stay open; the others sit behind one control.
 */
const P = 'simrides.cal.obligation';

function dayRange(days: readonly string[]): string {
  const first = days[0];
  const last = days[days.length - 1];
  if (!first) return '—';
  return last && last !== first ? `${formatDate(first)} – ${formatDate(last)}` : formatDate(first);
}

/** A note over several days says "period": nothing is simulated only on the days that hold real rides. */
const realKeys = (dayCount: number) => {
  const base = dayCount > 1 ? `${P}.realPeriod` : `${P}.real`;
  return { one: `${base}.one`, other: `${base}.other` } as Parameters<ReturnType<typeof useTranslation>['tPlural']>[0];
};

/** `HH:MM` on the Europe/Berlin wall clock, seconds cut off, as a left-to-right island. */
const clockOf = (ms: number): string => ltrFigureText(formatStamp(ms, false).slice(11, 16));

/** `DD.MM.` of an instant on the Europe/Berlin wall clock. */
const dateOf = (ms: number): string => `${formatStamp(ms, false).slice(8, 10)}.${formatStamp(ms, false).slice(5, 7)}.`;

/** One block as `06:00–07:00`; one that begins on another calendar day than the note's window leads with its date. */
function spanText(block: { startMs: number; endMs: number }, noteStartMs: number): string {
  const otherDay = formatStamp(block.startMs, false).slice(0, 10) !== formatStamp(noteStartMs, false).slice(0, 10);
  const clock = `${formatStamp(block.startMs, false).slice(11, 16)}–${formatStamp(block.endMs, false).slice(11, 16)}`;
  return ltrFigureText(otherDay ? `${dateOf(block.startMs)} ${clock}` : clock);
}

/** What the time record counts of the day against the note's window: the blocks, the ride count and the window. */
function RealWindowLine({ o }: { o: NoteObligation }) {
  const { t, tPlural } = useTranslation();
  const w = o.realWindow;
  if (!w) return null;
  const note = { noteFrom: clockOf(w.noteStartMs), noteTo: clockOf(w.noteEndMs) };
  if (w.blocks.length === 0) return <p>{t(`${P}.realWindow.noBlock` as TranslationKey, note)}</p>;
  return (
    <p>
      {tPlural({ one: `${P}.realWindow.one`, other: `${P}.realWindow.other` } as Parameters<typeof tPlural>[0], w.count, {
        spans: w.blocks.map(b => spanText(b, w.noteStartMs)).join(', '),
        ...note,
      })}
    </p>
  );
}

const stands = (o: NoteObligation) => o.outcome === 'simulated' || o.outcome === 'real_rides' || o.outcome === 'typed_rides';

function ObligationLine({ o }: { o: NoteObligation }) {
  const { t, tPlural } = useTranslation();
  const typeKey = noteTypeLabelKey(o.noteType);
  const missesWindow = realRidesMissWindow(o);
  const status = o.outcome === 'missing' ? 'missing' : o.outcome === 'partly' ? 'partly' : o.timeContradictory || missesWindow ? 'check' : 'ok';
  const cause = o.cause ? noteObligationKeys(o.cause) : null;
  const vars = o.cause === 'time_partly_met' && o.covered ? { from: clockOf(o.covered.startMs), to: clockOf(o.covered.endMs) } : undefined;
  return (
    <li className="grid grid-cols-1 gap-1 border-t border-edge pt-2 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={status === 'ok' ? 'positive' : 'caution'}>{t(`${P}.status.${status}` as TranslationKey)}</Badge>
        <span className="font-medium text-fg">
          <LtrFigure>{dayRange(o.days)}</LtrFigure> · {o.driverName} · {typeKey ? t(typeKey) : t('notes.one')}
        </span>
      </div>
      {o.outcome === 'real_rides' ? (
        <>
          {missesWindow ? <RealWindowLine o={o} /> : <p>{tPlural(realKeys(o.days.length), o.realRides)}</p>}
          <p className="text-fg-muted">{t(`${P}.real.next` as TranslationKey)}</p>
        </>
      ) : null}
      {o.outcome === 'typed_rides' ? <p>{t(`${P}.line.typed` as TranslationKey)}</p> : null}
      {o.outcome === 'simulated' ? (
        <p>{t(`${P}.line.simulated` as TranslationKey, { plate: ltrFigureText(o.duty?.plate ?? '—') })}</p>
      ) : null}
      {cause && o.cause && o.cause !== 'typed_rides_not_placed' ? (
        <>
          <p>{engineText(t, NOTE_OBLIGATION_CAUSE_TEXT[o.cause].text, cause.messageKey, vars)}</p>
          <p className="text-fg-muted">{engineText(t, NOTE_OBLIGATION_CAUSE_TEXT[o.cause].nextStep, cause.nextStepKey)}</p>
        </>
      ) : null}
      {o.timeContradictory ? <p>{t(`${P}.contradictory` as TranslationKey)}</p> : null}
    </li>
  );
}

export function NoteObligationsPanel({ result }: { result: FullMonthResult }) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  const all = result.noteObligations ?? [];
  if (all.length === 0) return null;
  const open = all.filter(obligationNeedsAction);
  const rest = all.filter(o => !obligationNeedsAction(o));
  const ok = all.filter(stands).length;
  return (
    <Alert tone={open.length > 0 ? 'caution' : 'positive'} title={t(`${P}.title` as TranslationKey)}>
      <p>{t(`${P}.count` as TranslationKey, { ok, total: all.length })}</p>
      <ul className="mt-2 grid grid-cols-1 gap-2">
        {open.map(o => <ObligationLine key={o.noteId} o={o} />)}
        {showAll ? rest.map(o => <ObligationLine key={o.noteId} o={o} />) : null}
      </ul>
      {rest.length > 0 ? (
        <Button variant="ghost" size="sm" className="mt-2" aria-expanded={showAll} onClick={() => setShowAll(v => !v)}>
          {t(`${P}.${showAll ? 'showLess' : 'showAll'}` as TranslationKey)}
        </Button>
      ) : null}
    </Alert>
  );
}
