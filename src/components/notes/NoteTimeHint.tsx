import { useTranslation } from '../../contexts/LanguageContext';
import { ltrFigureText } from '../ui/ltrFigureText';
import { cn } from '../ui/cn';
import { noteTimeHint } from '../../utils/noteTimeHint';
import type { NoteClockFields } from '../../utils/noteClockWindow';

/**
 * Under the two time fields of the note form: says how an end before the start
 * will be read, and asks whether the two were swapped when the window would be
 * longer than 12 hours. Never a refusal, never a changed value.
 */
export function NoteTimeHint({ fields, className }: { fields: NoteClockFields; className?: string }) {
  const { t } = useTranslation();
  const hint = noteTimeHint(fields);
  if (!hint) return null;
  const vars = { from: ltrFigureText(hint.from), to: ltrFigureText(hint.to), hours: ltrFigureText(hint.hours) };
  return (
    <p role="status" className={cn('text-xs', hint.contradictory ? 'text-caution' : 'text-fg-muted', className)}>
      {t('notes.time.hintNextDay', vars)}
      {hint.contradictory ? <> {t('notes.time.hintContradictory')}</> : null}
    </p>
  );
}
