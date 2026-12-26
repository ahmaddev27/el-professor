import { useTranslation } from '../../contexts/LanguageContext';
import { ltrFigureText } from '../ui/ltrFigureText';
import type { TranslationKey } from '../../i18n';
import { cn } from '../ui/cn';
import { noteTimeHint } from '../../utils/noteTimeHint';
import type { NoteClockFields } from '../../utils/noteClockWindow';

/**
 * Under the two time fields of the note form: says how an end before the start
 * will be read, and asks whether the two were swapped when the window would be
 * longer than 12 hours. Never a refusal, never a changed value.
 */
export function NoteTimeHint({ fields, className }: { fields: NoteClockFields; className?: string }) {
  const { t, language } = useTranslation();
  const hint = noteTimeHint(fields);
  if (!hint) return null;
  const unitKey = hint.unit === 'minutes' ? 'minutes' : language === 'ar' && hint.few ? 'hoursFew' : 'hours';
  const duration = t(`notes.time.duration.${unitKey}` as TranslationKey, { n: hint.value });
  const vars = { from: ltrFigureText(hint.from), to: ltrFigureText(hint.to), duration };
  return (
    <p role="status" className={cn('text-xs', hint.contradictory ? 'text-caution' : 'text-fg-muted', className)}>
      {t('notes.time.hintNextDay', vars)}
      {hint.contradictory ? <> {t('notes.time.hintContradictory')}</> : null}
    </p>
  );
}
