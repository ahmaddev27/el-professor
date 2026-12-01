import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Ban, Download, ExternalLink, FileUp, Plus, Receipt, Search, X } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useCompanySettings } from '../contexts/CompanySettingsContext';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import type { TranslationKey } from '../i18n';
import { useToast } from '../contexts/ToastContext';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DataTable,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Field,
  Input,
  Tooltip,
  formatDate,
  formatEuroCents,
  type DataTableColumn,
} from './ui';
import { exportGehaltsquittungPdf } from './GehaltsquittungDocument';
import { ReceiptAlert, useDocumentProblemMessage, useRefusalMessage, useSignedCopyPicker } from './GehaltsquittungParts';
import {
  loadReceipts,
  openSignedCopy,
  uploadSignedCopy,
  voidReceipt,
  type SalaryCashReceipt,
  type SalaryCashReceiptWithDriver,
} from '../lib/salaryCashReceipts';
import { toCents } from '../utils/money';
import { useColumnPickerExport } from '../contexts/ExportPickerContext';
import { buildGehaltsquittungExport } from '../utils/tableExportRows';
import { useExportChrome } from '../hooks/useExportChrome';
import {
  buildReceiptDocumentText,
  receiptCompany,
  receiptDocumentProblem,
  storedReceiptDocumentInput,
} from '../utils/salaryCashReceiptDocument';
import {
  berlinToday,
  outcomeIsUnknown,
  receiptScope,
  scopeRefusal,
  type ReceiptActionRefusal,
} from '../utils/salaryCashReceiptFlow';

/**
 * The company's Gehaltsquittungen on DocumentsPage: number, driver, period,
 * amount, status and signed copy, with the PDF, the signed copy and voiding.
 *
 * Anyone in the company may see the list and open a copy (the table's and the
 * bucket's SELECT policies); voiding and uploading need edit rights on salaries,
 * which the RPCs check again.
 */

const MONTH_KEYS: readonly TranslationKey[] = [
  'doc.month.january', 'doc.month.february', 'doc.month.march',     'doc.month.april',
  'doc.month.may',     'doc.month.june',     'doc.month.july',      'doc.month.august',
  'doc.month.september', 'doc.month.october', 'doc.month.november', 'doc.month.december',
];

type Row = SalaryCashReceiptWithDriver;
type ListState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; rows: Row[] };
type RowAction = 'pdf' | 'view' | 'upload';

export interface GehaltsquittungListProps {
  /** Bumped by the page when the dialog issued a receipt or attached a copy. */
  refreshKey: number;
  /** A receipt to find, e.g. when SalaryDetailsModal links to it. */
  focusReceiptId: string | null;
  onCreate: () => void;
}

export default function GehaltsquittungList({ refreshKey, focusReceiptId, onCreate }: GehaltsquittungListProps) {
  const { t } = useTranslation();
  const exportPicker = useColumnPickerExport();
  const exportChrome = useExportChrome();
  const refusalMessage = useRefusalMessage();
  const { success } = useToast();
  const { companyId, can } = useAuth();
  const { effectiveCompanyId, isViewingAsCompany } = useSuperAdmin();
  const { settings } = useCompanySettings();
  const picker = useSignedCopyPicker();
  const documentProblemMessage = useDocumentProblemMessage();

  // The table's SELECT policy reads the caller's own company, so platform staff
  // viewing another company would see an empty list that looks true. An account
  // with no company at all is a different situation, and says so.
  const outsideCompany = scopeRefusal(receiptScope({ companyId, effectiveCompanyId, isViewingAsCompany }));
  const sameCompany = outsideCompany === null;
  const mayEdit = can('salaries', 'edit');
  const company = useMemo(() => receiptCompany(settings), [settings]);

  const [state, setState] = useState<ListState>({ status: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<{ id: string; action: RowAction } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [voidTarget, setVoidTarget] = useState<Row | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const focusedRef = useRef<string | null>(null);

  const reload = useCallback(() => setReloadKey(current => current + 1), []);

  useEffect(() => {
    if (!sameCompany || !companyId) return undefined;
    let active = true;
    setState({ status: 'loading' });
    loadReceipts(companyId).then(
      rows => {
        if (active) setState({ status: 'ready', rows });
      },
      () => {
        if (active) setState({ status: 'error' });
      },
    );
    return () => {
      active = false;
    };
  }, [sameCompany, companyId, refreshKey, reloadKey]);

  useEffect(() => {
    if (!focusReceiptId || state.status !== 'ready' || focusedRef.current === focusReceiptId) return;
    focusedRef.current = focusReceiptId;
    const row = state.rows.find(candidate => candidate.id === focusReceiptId);
    if (row) setQuery(row.receipt_number);
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    sectionRef.current?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  }, [focusReceiptId, state]);

  const rows = useMemo(() => {
    if (state.status !== 'ready') return [];
    const needle = query.trim().toLocaleLowerCase('de');
    if (!needle) return state.rows;
    return state.rows.filter(
      row =>
        row.receipt_number.toLocaleLowerCase('de').includes(needle) ||
        (row.driver?.name ?? '').toLocaleLowerCase('de').includes(needle),
    );
  }, [state, query]);

  /**
   * The ledger as a workbook. "Every Gehaltsquittung for business year 2025,
   * including the voided ones" is a question an accountant asks and the screen
   * answers only by scrolling a 32-rem box.
   *
   * **The rule being preserved: a receipt's year is the stored `business_year`,
   * never the GQ-YYYY in its number.** That number is the salary's business year
   * since 20260919160000 and the payment's year before it, both conventions exist
   * in one company's history, and no receipt is ever renumbered — so the file
   * groups and sorts by `business_year` / `business_month`, nothing parses a
   * number, and nothing derives a business month. Voided receipts are present and
   * marked; there is no totals row, because a payout sum that includes Stornos is
   * wrong by every one of them.
   *
   * It exports `rows`, the memo the table draws, so the file carries the search
   * filter exactly as the screen does — and only while the read succeeded.
   */
  const handleExport = () => {
    const needle = query.trim();
    try {
      exportPicker.table('gehaltsquittungen', buildGehaltsquittungExport({
        rows,
        filterSummary: needle
          ? [t('ui.export.filterLine', { label: t('common.search'), value: needle }), t('gq.export.filterAll')]
          : [t('gq.export.filterAll')],
        today: berlinToday(),
        labels: {
          sheetTitle: t('gq.list.heading'),
          number: t('gq.col.number'),
          driver: t('common.driver'),
          businessYear: t('gq.export.businessYear'),
          businessMonth: t('gq.col.businessMonth'),
          periodFrom: t('gq.export.periodFrom'),
          periodTo: t('gq.export.periodTo'),
          paymentDate: t('gq.col.paymentDate'),
          amount: t('common.amount'),
          status: t('common.status'),
          voidedOn: t('gq.export.voidedOn'),
          signed: t('gq.col.signedCopy'),
          statusConfirmed: t('gq.status.confirmed'),
          statusVoided: t('gq.status.voided'),
          signedPresent: t('gq.signed.present'),
          signedMissing: t('gq.signed.missing'),
          monthNames: MONTH_KEYS.map(key => t(key)),
          chrome: exportChrome,
        },
      }));
    } catch {
      // toCents throws on an amount it cannot read. The table's own cell already
      // calls it on every row, so this is unreachable in practice — but a throw
      // in an onClick produces no file and no message, and the list has a place
      // to say so.
      setNotice(t('ui.export.failed'));
    }
  };

  const runRowAction = async (row: Row, action: RowAction, work: () => Promise<string | null>) => {
    setBusy({ id: row.id, action });
    setNotice(null);
    try {
      setNotice(await work());
    } finally {
      setBusy(null);
    }
  };

  const downloadPdf = (row: Row) =>
    runRowAction(row, 'pdf', async () => {
      // The names are today's company settings and driver record, not a copy
      // taken at confirmation, so an empty one refuses the print instead of
      // signing the receipt to nobody.
      const driver = { name: row.driver?.name ?? '', gender: row.driver?.gender ?? null };
      const input = storedReceiptDocumentInput(row, driver, company);
      const problem = receiptDocumentProblem(input);
      if (problem) return documentProblemMessage(problem);
      try {
        await exportGehaltsquittungPdf(buildReceiptDocumentText(input));
        return null;
      } catch {
        return t('gq.pdf.failed');
      }
    });

  const viewCopy = (row: Row) =>
    runRowAction(row, 'view', async () =>
      row.signed_copy_path && (await openSignedCopy(row.signed_copy_path)) ? null : t('gq.signed.openFailed'),
    );

  const uploadCopy = (row: Row, file: File) =>
    runRowAction(row, 'upload', async () => {
      if (!companyId) return refusalMessage('company_mismatch');
      try {
        const result = await uploadSignedCopy(companyId, row, file);
        if (!result.ok) return refusalMessage(result.refusal);
        success(t('gq.signed.uploaded'));
        reload();
        return null;
      } catch {
        return refusalMessage('upload_failed');
      }
    });

  const columns: DataTableColumn<Row>[] = [
    {
      id: 'number',
      header: t('gq.col.number'),
      value: row => row.receipt_number,
      sortable: true,
      cell: row => <span className="whitespace-nowrap font-medium tabular-nums">{row.receipt_number}</span>,
    },
    {
      id: 'driver',
      header: t('common.driver'),
      value: row => row.driver?.name ?? '',
      sortable: true,
    },
    {
      id: 'period',
      header: t('common.period'),
      value: row => row.period_start,
      sortable: true,
      hideBelow: 'md',
      cell: row => (
        <span className="whitespace-nowrap tabular-nums">
          {formatDate(row.period_start)} – {formatDate(row.period_end)}
        </span>
      ),
    },
    // The number's GQ-YYYY is the salary's business year, so a January period
    // can carry the previous year's number. The column that explains it is a
    // stored value, never one derived from the period shown beside it.
    {
      id: 'businessMonth',
      header: t('gq.col.businessMonth'),
      value: row => row.business_year * 12 + row.business_month,
      sortable: true,
      hideBelow: 'lg',
      cell: row => (
        <span className="whitespace-nowrap">
          {MONTH_KEYS[row.business_month - 1] ? t(MONTH_KEYS[row.business_month - 1]) : row.business_month} {row.business_year}
        </span>
      ),
    },
    {
      id: 'paymentDate',
      header: t('gq.col.paymentDate'),
      value: row => row.payment_date,
      kind: 'date',
      sortable: true,
      hideBelow: 'lg',
    },
    {
      id: 'amount',
      header: t('common.amount'),
      value: row => toCents(row.amount),
      kind: 'number',
      sortable: true,
      cell: row => formatEuroCents(toCents(row.amount)),
    },
    {
      id: 'status',
      header: t('common.status'),
      value: row => row.status,
      sortable: true,
      cell: row =>
        row.status === 'voided' ? (
          <span className="grid justify-items-start gap-0.5 py-1">
            <Badge tone="neutral">
              <Ban aria-hidden />
              {t('gq.status.voided')}
            </Badge>
            {row.voided_at ? (
              <span className="whitespace-nowrap text-xs text-fg-subtle">
                {t('gq.status.voidedOn', { date: formatDate(berlinToday(new Date(row.voided_at))) })}
              </span>
            ) : null}
          </span>
        ) : (
          <Badge tone="positive">{t('gq.status.confirmed')}</Badge>
        ),
    },
    {
      id: 'signed',
      header: t('gq.col.signedCopy'),
      value: row => (row.signed_copy_path ? 1 : 0),
      sortable: true,
      hideBelow: 'sm',
      cell: row => {
        if (row.status === 'voided' && !row.signed_copy_path) {
          return (
            <>
              <span aria-hidden className="text-fg-subtle">-</span>
              <span className="sr-only">{t('ui.table.noValue')}</span>
            </>
          );
        }
        return row.signed_copy_path ? (
          <Badge tone="positive">{t('gq.signed.present')}</Badge>
        ) : (
          <Badge tone="caution">{t('gq.signed.missing')}</Badge>
        );
      },
    },
  ];

  const rowActions = (row: Row) => {
    const running = busy?.id === row.id ? busy.action : null;
    const canChange = mayEdit && row.status === 'confirmed';
    return (
      <>
        <Tooltip content={t('gq.pdf.download')}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('gq.action.pdfAria', { number: row.receipt_number })}
            loading={running === 'pdf'}
            disabled={busy !== null}
            onClick={() => void downloadPdf(row)}
          >
            {running === 'pdf' ? null : <Download aria-hidden />}
          </Button>
        </Tooltip>
        {row.signed_copy_path ? (
          <Tooltip content={t('gq.action.view')}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('gq.action.viewAria', { number: row.receipt_number })}
              loading={running === 'view'}
              disabled={busy !== null}
              onClick={() => void viewCopy(row)}
            >
              {running === 'view' ? null : <ExternalLink aria-hidden className="rtl:-scale-x-100" />}
            </Button>
          </Tooltip>
        ) : null}
        {canChange ? (
          <Tooltip content={row.signed_copy_path ? t('gq.signed.replace') : t('gq.action.upload')}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t(row.signed_copy_path ? 'gq.action.replaceAria' : 'gq.action.uploadAria', {
                number: row.receipt_number,
              })}
              loading={running === 'upload'}
              disabled={busy !== null}
              onClick={() => picker.pick(file => void uploadCopy(row, file))}
            >
              {running === 'upload' ? null : <FileUp aria-hidden />}
            </Button>
          </Tooltip>
        ) : null}
        {canChange ? (
          <Tooltip content={t('gq.action.void')}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('gq.action.voidAria', { number: row.receipt_number })}
              disabled={busy !== null}
              onClick={() => setVoidTarget(row)}
            >
              <Ban aria-hidden />
            </Button>
          </Tooltip>
        ) : null}
      </>
    );
  };

  const searching = query.trim() !== '' && state.status === 'ready' && state.rows.length > 0;
  const emptyState = searching ? (
    <EmptyState
      size="sm"
      icon={Search}
      title={t('gq.list.noMatch')}
      action={
        <Button variant="secondary" size="sm" onClick={() => setQuery('')}>
          <X aria-hidden />
          {t('gq.list.clearSearch')}
        </Button>
      }
    />
  ) : (
    <EmptyState
      size="sm"
      icon={Receipt}
      title={t('gq.list.empty')}
      description={t('gq.list.emptyHint')}
      action={
        mayEdit ? (
          <Button size="sm" onClick={onCreate}>
            <Plus aria-hidden />
            {t('gq.action.new')}
          </Button>
        ) : undefined
      }
    />
  );

  return (
    <section ref={sectionRef} id="gehaltsquittungen" aria-labelledby="gq-list-heading" className="scroll-mt-4 font-ui">
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle as="h2" id="gq-list-heading">
              {t('gq.list.heading')}
            </CardTitle>
            <CardDescription>{t('gq.list.description')}</CardDescription>
          </div>
          {sameCompany ? (
            <div className="flex flex-wrap items-center gap-2">
              {/* Reading the ledger needs no edit right, so the export is not
                  behind mayEdit — and it is withheld until the read succeeded,
                  because an empty sheet would read as "no receipts". */}
              <Button
                variant="secondary"
                disabled={state.status !== 'ready' || rows.length === 0}
                onClick={handleExport}
              >
                <Download aria-hidden />
                {t('common.exportExcelShort')}
              </Button>
              {mayEdit ? (
                <Button onClick={onCreate}>
                  <Plus aria-hidden />
                  {t('gq.action.new')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </CardHeader>
        <CardContent className="grid gap-4">
          {outsideCompany ? (
            <ReceiptAlert tone="caution">{refusalMessage(outsideCompany)}</ReceiptAlert>
          ) : (
            <>
              <div className="relative w-full max-w-sm">
                <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
                <Input
                  type="search"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  placeholder={t('gq.list.search')}
                  aria-label={t('gq.list.search')}
                  className="ps-9"
                />
              </div>
              {notice ? <ReceiptAlert tone="critical">{notice}</ReceiptAlert> : null}
              <DataTable
                caption={t('gq.list.caption')}
                columns={columns}
                rows={rows}
                getRowId={row => row.id}
                loading={state.status === 'loading'}
                error={state.status === 'error'}
                onRetry={reload}
                rowActions={rowActions}
                rowActionsLabel={t('doc.tableActions')}
                emptyState={emptyState}
                density="compact"
                scrollClassName="max-h-[32rem]"
              />
              {!mayEdit ? <p className="text-xs text-fg-subtle">{t('gq.list.readOnly')}</p> : null}
            </>
          )}
        </CardContent>
      </Card>
      {picker.input}
      <VoidReceiptDialog
        receipt={voidTarget}
        onClose={() => setVoidTarget(null)}
        onVoided={voided => {
          success(t('gq.void.done', { number: voided.receipt_number }));
          reload();
        }}
        onUnknownOutcome={reload}
      />
    </section>
  );
}

function VoidReceiptDialog({
  receipt,
  onClose,
  onVoided,
  onUnknownOutcome,
}: {
  receipt: Row | null;
  onClose: () => void;
  onVoided: (receipt: SalaryCashReceipt) => void;
  onUnknownOutcome: () => void;
}) {
  const { t } = useTranslation();
  const refusalMessage = useRefusalMessage();
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<ReceiptActionRefusal | null>(null);

  useEffect(() => {
    if (!receipt) return;
    setReason('');
    setTouched(false);
    setRefusal(null);
  }, [receipt]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!receipt || busy) return;
    setTouched(true);
    if (!reason.trim()) return;
    setBusy(true);
    setRefusal(null);
    try {
      // Voiding is idempotent in the database: a voided receipt comes back unchanged.
      const result = await voidReceipt(receipt.id, reason.trim());
      if (result.ok) {
        onVoided(result.receipt);
        onClose();
        return;
      }
      setRefusal(result.refusal);
      if (outcomeIsUnknown(result.refusal)) onUnknownOutcome();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={receipt !== null}
      onOpenChange={open => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('gq.void.title', { number: receipt?.receipt_number ?? '' })}</DialogTitle>
          <DialogDescription>
            {receipt && !receipt.books_cash
              ? t('gq.void.bodyIssued', { amount: formatEuroCents(toCents(receipt.amount)) })
              : t('gq.void.body', { amount: receipt ? formatEuroCents(toCents(receipt.amount)) : '' })}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={event => void submit(event)} className="grid gap-4" noValidate>
          <Field
            label={t('gq.void.reason')}
            hint={t('gq.void.reasonHint')}
            error={touched && !reason.trim() ? t('gq.refusal.invalidReason') : undefined}
            required
          >
            <Input value={reason} onChange={event => setReason(event.target.value)} maxLength={500} />
          </Field>
          {refusal ? <ReceiptAlert tone="critical">{refusalMessage(refusal)}</ReceiptAlert> : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary" disabled={busy}>
                {t('common.cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" variant="danger" loading={busy}>
              {t('gq.action.void')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
