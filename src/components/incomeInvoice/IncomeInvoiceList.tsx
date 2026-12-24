import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import { loadInvoicePage, previewInvoice } from '../../lib/incomeInvoiceClient';
import { berlinDate } from '../../utils/incomeInvoice/documentModel';
import { figuresChangedSinceIssue } from '../../utils/incomeInvoice/previewState';
import { INCOME_INVOICE_STATUS_LABEL_KEYS } from '../../utils/incomeInvoiceLabelKeys';
import type { IssuedInvoice } from '../../utils/incomeInvoice/types';
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle, DataTable, LtrFigure, type DataTableColumn } from '../ui';
import IncomeInvoiceCancelDialog from './IncomeInvoiceCancelDialog';
import InvoiceDownloadButton from './InvoiceDownloadButton';
import { rangeText } from './rangeText';
import SeriesControl from './SeriesControl';

interface IncomeInvoiceListProps {
  companyId: string;
  /** A member of the company with the right to write `income`; a platform session has none. */
  canWrite: boolean;
  isAdmin: boolean;
  /** Bumped after an issue, so the list reads again. */
  reloadKey: number;
}

type Check = 'checking' | 'same' | 'changed' | 'failed';

function useInvoices(companyId: string, reloadKey: number) {
  const [documents, setDocuments] = useState<IssuedInvoice[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  // Two reads can overlap (a reload or another company while "Mehr laden" is on
  // its way, or a second click). Only the newest installs its answer or its
  // failure, and only the newest ends the loading state.
  const latest = useRef(0);
  // A further page extends the list on screen, so none is asked for while a
  // first page is on its way: its offset would belong to the list being replaced.
  const replacing = useRef(false);

  const load = useCallback(async (offset: number) => {
    if (offset > 0 && replacing.current) return;
    const ticket = ++latest.current;
    setLoadFailed(false);
    if (offset === 0) {
      replacing.current = true;
      setLoading(true);
    }
    try {
      const page = await loadInvoicePage(companyId, offset);
      if (ticket !== latest.current) return;
      setDocuments(current => (offset === 0 ? page.documents : [...current, ...page.documents]));
      setHasMore(page.hasMore);
    } catch (error) {
      if (ticket !== latest.current) return;
      console.error('Could not load the invoices:', error);
      setLoadFailed(true);
    } finally {
      if (ticket === latest.current) {
        replacing.current = false;
        setLoading(false);
      }
    }
  }, [companyId]);

  useEffect(() => { void load(0); }, [load, reloadKey]);

  return { documents, hasMore, loading, loadFailed, load };
}

const statusOf = (invoice: IssuedInvoice) =>
  invoice.rows.every(row => row.status === 'cancelled') ? 'cancelled' : 'issued';

export default function IncomeInvoiceList({ companyId, canWrite, isAdmin, reloadKey }: IncomeInvoiceListProps) {
  const { t } = useTranslation();
  const { documents, hasMore, loading, loadFailed, load } = useInvoices(companyId, reloadKey);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [cancelling, setCancelling] = useState<IssuedInvoice | null>(null);

  const check = async (invoice: IssuedInvoice) => {
    setChecks(current => ({ ...current, [invoice.id]: 'checking' }));
    const result = await previewInvoice(invoice.periodFrom, invoice.periodTo, invoice.splitMode);
    const next: Check = !result.ok ? 'failed' : figuresChangedSinceIssue(invoice, result.value) ? 'changed' : 'same';
    setChecks(current => ({ ...current, [invoice.id]: next }));
  };

  const columns: DataTableColumn<IssuedInvoice>[] = [
    {
      id: 'period',
      header: t('inc.invoice.col.period'),
      cell: doc => <LtrFigure>{rangeText({ start: doc.periodFrom, end: doc.periodTo })}</LtrFigure>,
    },
    { id: 'numbers', header: t('inc.invoice.list.numbers'), cell: doc => <LtrFigure>{numbersText(doc)}</LtrFigure> },
    { id: 'issuedAt', header: t('inc.invoice.list.issuedAt'), hideBelow: 'md', cell: doc => <LtrFigure>{berlinDate(doc.issuedAt)}</LtrFigure> },
    { id: 'status', header: t('inc.invoice.list.status'), cell: doc => <StatusCell invoice={doc} check={checks[doc.id]} /> },
  ];

  const actions = (doc: IssuedInvoice) => (
    <div className="flex flex-wrap items-start justify-end gap-2">
      <InvoiceDownloadButton invoice={doc} />
      <Button variant="ghost" size="sm" onClick={() => void check(doc)} disabled={checks[doc.id] === 'checking'}>
        {t('inc.invoice.list.checkFigures')}
      </Button>
      {isAdmin && canWrite && statusOf(doc) === 'issued' ? (
        <Button variant="ghost" size="sm" onClick={() => setCancelling(doc)}>{t('inc.invoice.cancel.action')}</Button>
      ) : null}
    </div>
  );

  return (
    <Card className="font-ui">
      <CardHeader><CardTitle>{t('inc.invoice.list.title')}</CardTitle></CardHeader>
      <CardContent className="grid grid-cols-1 gap-3">
        {loadFailed ? (
          <Alert tone="critical" action={<Button variant="secondary" size="sm" onClick={() => void load(0)}>{t('belege.reload')}</Button>}>
            {t('inc.invoice.list.loadFailed')}
          </Alert>
        ) : (
          <DataTable
            caption={t('inc.invoice.list.title')}
            columns={columns}
            rows={documents}
            getRowId={doc => doc.id}
            loading={loading}
            emptyState={<p className="p-4 text-[13px] text-fg-muted">{t('inc.invoice.list.empty')}</p>}
            rowActions={actions}
            rowActionsLabel={t('inc.invoice.list.actions')}
          />
        )}
        {!loadFailed && hasMore ? (
          <Button
            variant="secondary" size="sm" className="justify-self-start" disabled={loading}
            onClick={() => void load(documents.length)}
          >
            {t('inc.invoice.list.more')}
          </Button>
        ) : null}
        {isAdmin && canWrite ? <SeriesControl key={reloadKey} companyId={companyId} /> : null}
      </CardContent>
      {cancelling ? (
        <IncomeInvoiceCancelDialog
          invoice={cancelling} onClose={() => setCancelling(null)} onCancelled={() => void load(0)}
        />
      ) : null}
    </Card>
  );
}

function numbersText(invoice: IssuedInvoice): string {
  const numbers = invoice.rows.map(row => row.number);
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  return first === last ? `${first}` : `${first}–${last}`;
}

function StatusCell({ invoice, check }: { invoice: IssuedInvoice; check?: Check }) {
  const { t } = useTranslation();
  const status = statusOf(invoice);
  const partly = status === 'issued' && invoice.rows.some(row => row.status === 'cancelled');
  return (
    <div className="grid justify-items-start gap-1">
      <Badge tone={status === 'cancelled' ? 'critical' : 'positive'}>{t(INCOME_INVOICE_STATUS_LABEL_KEYS[status])}</Badge>
      {partly ? <span className="text-[12px] text-fg-muted">{t('inc.invoice.list.partlyCancelled')}</span> : null}
      {check === 'changed' ? <span role="status" className="text-[12px] text-caution">{t('inc.invoice.list.changed')}</span> : null}
      {check === 'same' ? <span role="status" className="text-[12px] text-fg-muted">{t('inc.invoice.list.unchanged')}</span> : null}
      {check === 'failed' ? <span role="status" className="text-[12px] text-critical">{t('inc.invoice.error.unknown')}</span> : null}
    </div>
  );
}
