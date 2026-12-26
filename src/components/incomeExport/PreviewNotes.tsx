import { Link } from 'react-router-dom';
import { useTranslation } from '../../contexts/LanguageContext';
import {
  previewBlocks, previewHints, type BlockKind, type HintKind,
} from '../../utils/incomeExport/previewState';
import type { DateRange, InvoiceLetterhead, InvoicePreview } from '../../utils/incomeExport/types';
import type { TranslationKey } from '../../i18n';
import { Alert, formatEuroCents, ltrFigureText } from '../ui';

const BLOCK_KEYS: Record<BlockKind, TranslationKey> = {
  noUberRows: 'inc.invoice.block.noUberRows',
};

const HINT_KEYS: Record<HintKind, TranslationKey> = {
  cut: 'inc.export.hint.cut',
  correctionWindow: 'inc.export.hint.correctionWindow',
  historyOpen: 'inc.export.hint.historyOpen',
  historyWaiting: 'inc.invoice.warn.historyWaiting',
  daysWithoutUber: 'inc.invoice.warn.daysWithoutUber',
  handExcluded: 'inc.invoice.warn.handExcluded',
  unmatched: 'inc.invoice.warn.unmatched',
  negativeTransfer: 'inc.invoice.warn.negativeTransfer',
  letterheadIncomplete: 'inc.export.hint.letterheadIncomplete',
};

interface PreviewNotesProps {
  preview: InvoicePreview;
  printed: DateRange;
  isAdmin: boolean;
}

const withAmount = (vars?: Record<string, string | number>) =>
  vars && 'handAmountCents' in vars
    ? { ...vars, amount: ltrFigureText(formatEuroCents(Number(vars.handAmountCents))) }
    : vars;

/** What stops the download (one thing), then everything worth a look. Hints never stop anyone. */
export default function PreviewNotes({ preview, printed, isAdmin }: PreviewNotesProps) {
  const { t } = useTranslation();
  return (
    <div className="grid grid-cols-1 gap-2">
      {previewBlocks(preview).map(block => (
        <Alert key={block.kind} tone="critical">{t(BLOCK_KEYS[block.kind])}</Alert>
      ))}
      {previewHints(preview, printed).map((hint, index) => (
        <Alert key={`${hint.kind}-${index}`} tone="caution">{t(HINT_KEYS[hint.kind], withAmount(hint.vars))}</Alert>
      ))}
      <Letterhead head={preview.letterhead} isAdmin={isAdmin} />
    </div>
  );
}

/** What will be printed at the top; what is missing is just not printed. */
function Letterhead({ head, isAdmin }: { head: InvoiceLetterhead; isAdmin: boolean }) {
  const { t } = useTranslation();
  const lines = [head.name, head.streetLine, head.cityLine, head.email, head.vatId].filter(Boolean);
  return (
    <div className="grid grid-cols-1 gap-1 rounded-tile border border-edge px-3.5 py-3 text-[13px]">
      <p className="font-[550] text-fg">{t('inc.invoice.letterhead.title')}</p>
      <div dir="ltr" lang="de" className="text-fg-muted">
        {lines.map((line, index) => <p key={index}>{line}</p>)}
      </div>
      {isAdmin
        ? <Link to="/settings" className="justify-self-start text-brand-text underline">{t('inc.invoice.letterhead.edit')}</Link>
        : null}
    </div>
  );
}
