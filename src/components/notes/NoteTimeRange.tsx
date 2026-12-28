import { LtrFigure } from '../ui';
import { useTranslation } from '../../contexts/LanguageContext';
import { clockMinute } from '../../utils/noteClockWindow';

/**
 * A time range on a note or a ride, `HH:MM–HH:MM`, left to right in every
 * language (in Arabic the plain text "06:00–03:00" is mirrored and reads as
 * 03:00 to 06:00). An end before the start lies on the next day: it gets `+1`
 * and a spoken "endet am Folgetag". Equal times are one moment, no `+1`.
 * Screen output only; a printed or exported time keeps its German string.
 */
interface Props {
  start: string | null | undefined;
  end: string | null | undefined;
  className?: string;
}

const hhmm = (value: string | null | undefined): string => (value ? value.slice(0, 5) : '—');

export function NoteTimeRange({ start, end, className }: Props) {
  const { t } = useTranslation();
  const from = clockMinute(start);
  const to = clockMinute(end);
  const nextDay = from !== null && to !== null && to < from;
  return (
    <>
      <LtrFigure className={className}>
        {hhmm(start)}–{hhmm(end)}{nextDay ? ' +1' : ''}
      </LtrFigure>
      {nextDay ? <span className="sr-only">{t('notes.time.endsNextDay')}</span> : null}
    </>
  );
}
