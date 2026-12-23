import { Link } from 'react-router-dom';
import { useTranslation } from '../../contexts/LanguageContext';
import { previewBlocks, previewWarnings, type BlockKind, type WarningKind } from '../../utils/incomeInvoice/previewState';
import { hasUnprintableLetterhead } from '../../utils/incomeInvoice/documentModel';
import type { DateRange, InvoiceLetterhead, InvoicePreview } from '../../utils/incomeInvoice/types';
import type { TranslationKey } from '../../i18n';
import { Alert, formatEuroCents, ltrFigureText } from '../ui';
import SeriesControl from './SeriesControl';

const BLOCK_KEYS: Record<BlockKind, TranslationKey> = {
  periodNotOver: 'inc.invoice.block.periodNotOver',
  correctionWindow: 'inc.invoice.block.correctionWindow',
  historyOpen: 'inc.invoice.block.historyOpen',
  multiDayCut: 'inc.invoice.block.multiDayCut',
  overlap: 'inc.invoice.block.overlap',
  noUberRows: 'inc.invoice.block.noUberRows',
  seriesNotSet: 'inc.invoice.block.seriesNotSet',
  letterheadIncomplete: 'inc.invoice.block.letterheadIncomplete',
};

const WARNING_KEYS: Record<WarningKind, TranslationKey> = {
  daysWithoutUber: 'inc.invoice.warn.daysWithoutUber',
  handExcluded: 'inc.invoice.warn.handExcluded',
  unmatched: 'inc.invoice.warn.unmatched',
  negativeTransfer: 'inc.invoice.warn.negativeTransfer',
  historyWaiting: 'inc.invoice.warn.historyWaiting',
};

interface PreviewNotesProps {
  preview: InvoicePreview;
  range: DateRange;
  companyId: string;
  isAdmin: boolean;
  onSeriesSaved: () => void;
}

/** Everything that stops the issue, then everything worth a look before it. */
export default function PreviewNotes({ preview, range, companyId, isAdmin, onSeriesSaved }: PreviewNotesProps) {
  const { t } = useTranslation();
  const blocks = previewBlocks(preview, range);
  const warnings = previewWarnings(preview);
  const blockText = (kind: BlockKind, vars?: Record<string, string | number>) =>
    kind === 'seriesNotSet' && !isAdmin
      ? t('inc.invoice.block.seriesNotSetAdmin')
      : t(BLOCK_KEYS[kind], vars);
  const warningVars = (vars?: Record<string, string | number>) =>
    vars && 'handAmountCents' in vars
      ? { ...vars, amount: ltrFigureText(formatEuroCents(Number(vars.handAmountCents))) }
      : vars;

  return (
    <div className="grid grid-cols-1 gap-2">
      {blocks.map((block, index) => (
        <Alert key={`${block.kind}-${index}`} tone="critical">{blockText(block.kind, block.vars)}</Alert>
      ))}
      {isAdmin && preview.nextNumber === null ? <SeriesControl companyId={companyId} onSaved={onSeriesSaved} /> : null}
      {warnings.map(warning => (
        <Alert key={warning.kind} tone="caution">{t(WARNING_KEYS[warning.kind], warningVars(warning.vars))}</Alert>
      ))}
      {hasUnprintableLetterhead(preview.letterhead)
        ? <Alert tone="caution">{t('inc.invoice.warn.letterheadGlyphs')}</Alert>
        : null}
      <Letterhead head={preview.letterhead} isAdmin={isAdmin} />
    </div>
  );
}

/** What will be printed at the top; it is stored with the invoice and never changes afterwards. */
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
