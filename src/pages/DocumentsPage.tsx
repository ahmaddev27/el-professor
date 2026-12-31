import React, { useState, useEffect, useCallback, useMemo, useRef, useId } from 'react';
import { Clock, ChevronRight, ChevronDown, Receipt, Car, Trash2, ExternalLink, FileDown, FileSpreadsheet, RotateCw, Download, Mail, type LucideIcon } from 'lucide-react';
import TrinkgeldQuittungModal from '../components/TrinkgeldQuittungModal';
import MietwagenauftragModal from '../components/MietwagenauftragModal';
import StundennachweisMailDialog from '../components/StundennachweisMailDialog';
import MonthlyDocumentsButton from '../components/monthlyDocuments/MonthlyDocumentsButton';
import { isMailableSheet, mailedCurrentSheet } from '../lib/stundennachweisMail';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { ausgleichDisclosureFromSettings, exportStundennachweisAsPdf, toPdfDayRow } from '../utils/stundennachweisPdfExport';
// minsToDecimal and totalMins were declared in this file. They moved into the
// export module so that the spreadsheet's hours and the screen's hours are one
// function and cannot drift apart; both bodies are unchanged and every call
// site below still reads exactly as it did.
import {
  buildArchiveExportOptions,
  minsToDecimal,
  totalMins,
  type ArchiveExportLabels,
} from '../utils/stundennachweisArchiveExport';
import { useColumnPickerExport } from '../contexts/ExportPickerContext';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import { useCompanyScope } from '../hooks/useCompanyScope';
import { deleteChecked, type WriteOutcome } from '../lib/writeOutcome';
import type { TranslationKey } from '../i18n';
import {
  Alert,
  Badge,
  Button,
  Card,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  PageHeader,
  Skeleton,
  Tooltip,
  cn,
  formatEuro,
  type DataTableColumn,
} from '../components/ui';

// ── Types ─────────────────────────────────────────────────────────────────────

interface SavedRecord {
  id: string;
  driver_id: string;
  driver_name: string;
  personalnummer: string | null;
  month: number;
  year: number;
  grundlohn_min: number;
  nachtarbeit_min: number;
  nacht04_min: number;
  samstag_min: number;
  sonntag_min: number;
  feiertag_min: number;
  weihnachten_min: number;
  working_days: number;
  rows_json: unknown[];
  saved_at: string;
  updated_at: string;
  generation_source?: string | null;
  source_import_id?: string | null;
  generated_at?: string | null;
  warnings_json?: string[] | null;
  hourly_rate?: number | null;
  calculated_salary?: number | null;
  pdf_storage_path?: string | null;
  snapshot_hash?: string | null;
  /** Set by the database from the run the record was saved from; never cleared. */
  is_simulated?: boolean;
  /** `{ ausgleich }` on a Monatsplanung record (ausgleichSettingsOf). */
  generation_settings_json?: unknown;
  /** Written by `send-document` alone (20261206120000); null until a mail went out. */
  mailed_at?: string | null;
  mailed_recipient_count?: number | null;
}

interface MonthGroup {
  key: string;
  year: number;
  month: number;
  label: string;
  records: SavedRecord[];
  totalMins: number;
  totalGross: number | null;
}

// There are deliberately two month-name tables.
//
// MONTH_NAMES_DE is document text: it names the Stundennachweis PDF handed to
// the Steuerberater, so it must stay German in both UI languages and must never
// be routed through the dictionary.
const MONTH_NAMES_DE = [
  'Januar', 'Februar', 'März', 'April', 'Mai', 'Juni',
  'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember',
];

// MONTH_NAME_KEYS is the screen-text counterpart, used only for the archive
// group headings. It holds TranslationKeys because this list is module-level
// and t() is a hook value; every consumer resolves it at the call site.
const MONTH_NAME_KEYS: TranslationKey[] = [
  'doc.month.january', 'doc.month.february', 'doc.month.march',     'doc.month.april',
  'doc.month.may',     'doc.month.june',     'doc.month.july',      'doc.month.august',
  'doc.month.september', 'doc.month.october', 'doc.month.november', 'doc.month.december',
];

function fmtDec(v: number): string {
  return v.toFixed(2).replace('.', ',');
}

// ── PDF export — uses the shared renderer (Schicht 3, no Samstag column) ─────

function exportSavedPDF(rec: SavedRecord): void {
  const { month, year, driver_name, personalnummer, rows_json } = rec;
  const rows = (rows_json as Record<string, unknown>[]).map(r =>
    toPdfDayRow(r, month, year),
  );
  const totals = {
    grundlohn:   rec.grundlohn_min,
    nachtarbeit: rec.nachtarbeit_min,
    nacht04:     rec.nacht04_min,
    sonntag:     rec.sonntag_min,
    feiertag:    rec.feiertag_min,
    weihnachten: rec.weihnachten_min,
  };
  const warnings = Array.isArray(rec.warnings_json) ? rec.warnings_json : [];
  exportStundennachweisAsPdf(
    {
      driver: { name: driver_name, personalnummer }, month, year, rows, totals, warnings, simulated: rec.is_simulated === true,
      ausgleichDisclosure: ausgleichDisclosureFromSettings(rec.generation_settings_json),
    },
    `Stundennachweis_${driver_name.replace(/\s+/g, '_')}_${MONTH_NAMES_DE[month - 1]}_${year}`,
  );
}

// ── Component ─────────────────────────────────────────────────────────────────

const DocumentsPage: React.FC = () => {
  const navigate = useNavigate();
  const { effectiveCompanyId: companyId } = useSuperAdmin();
  // `saved_stundennachweise` is gated by the Dokumente page right (an editor does
  // not hold it); a refused DELETE is silent (lib/writeOutcome.ts).
  const mayEdit = useCompanyScope().can('documents', 'edit');
  const { t, tPlural } = useTranslation();
  const exportPicker = useColumnPickerExport();
  const [isTrinkgeldModalOpen, setIsTrinkgeldModalOpen] = useState(false);
  const [isMietwagenModalOpen, setIsMietwagenModalOpen] = useState(false);
  // Bumped when the dialog issues a receipt or attaches a signed copy, so the list reloads.

  // SalaryDetailsModal links a locked payment to its receipt through router state.

  // Saved Stundennachweise archive
  const [savedRecords, setSavedRecords] = useState<SavedRecord[]>([]);
  const [loadingArchive, setLoadingArchive] = useState(true);
  // THE RULE: a figure whose load failed is not shown, and not exported. An
  // empty archive and a total of 0,00 € are claims; a refused read is not
  // evidence for either, and this is the screen an operator opens looking for a
  // document they know they saved. Named for the archive alone because the page
  // has three reads and only this one is covered.
  const [archiveFailed, setArchiveFailed] = useState(false);

  // Single-row delete
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  // Group expand/collapse — keyed by "${year}-${month}"
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const initializedExpand = useRef(false);

  // Mailing a month to the company's administrators (send-document).
  const [mailGroupKey, setMailGroupKey] = useState<string | null>(null);
  // Reloaded when the dialog closes rather than while it is open, so a failed
  // reload cannot take the dialog and its per-mail result away.
  const mailDelivered = useRef(false);

  // Group-level delete
  const [deleteGroupKey, setDeleteGroupKey] = useState<string | null>(null);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [groupDeleteError, setGroupDeleteError] = useState('');

  const loadArchive = useCallback(async () => {
    if (!companyId) return;
    setLoadingArchive(true);
    setArchiveFailed(false);
    const { data, error } = await supabase
      .from('saved_stundennachweise')
      .select('*')
      .eq('company_id', companyId)
      .order('year', { ascending: false })
      .order('month', { ascending: false })
      .order('driver_name');
    if (error) {
      // `data` is null on a refused read, so the old `(data || [])` turned every
      // refusal into an empty archive and the screen said "nothing saved".
      // Clearing the list as well matters on a change of company: a previous
      // company's records must not stay on screen under this one's name.
      setArchiveFailed(true);
      setSavedRecords([]);
      setLoadingArchive(false);
      return;
    }
    setSavedRecords((data || []) as SavedRecord[]);
    setLoadingArchive(false);
  }, [companyId]);

  useEffect(() => { loadArchive(); }, [loadArchive]);

  // Group records by month/year, sorted newest first, rows sorted by driver_name
  const monthGroups = useMemo<MonthGroup[]>(() => {
    const map = new Map<string, SavedRecord[]>();
    for (const rec of savedRecords) {
      const key = `${rec.year}-${String(rec.month).padStart(2, '0')}`;
      const arr = map.get(key) ?? [];
      arr.push(rec);
      map.set(key, arr);
    }
    const groups: MonthGroup[] = [];
    for (const [key, records] of map) {
      const [yearStr, monthStr] = key.split('-');
      const year = Number(yearStr);
      const month = Number(monthStr);
      const sorted = [...records].sort((a, b) => a.driver_name.localeCompare(b.driver_name, 'de'));
      const groupTotalMins = sorted.reduce((s, r) => s + totalMins(r), 0);
      const grossValues = sorted.map(r => r.calculated_salary ?? null);
      const totalGross = grossValues.every(v => v != null)
        ? Math.round(grossValues.reduce((s, v) => s + (v as number), 0) * 100) / 100
        : null;
      groups.push({
        key,
        year,
        month,
        label: `${t(MONTH_NAME_KEYS[month - 1])} ${year}`,
        records: sorted,
        totalMins: groupTotalMins,
        totalGross,
      });
    }
    // newest first
    groups.sort((a, b) => b.year !== a.year ? b.year - a.year : b.month - a.month);
    return groups;
  }, [savedRecords, t]);

  // Auto-expand the newest group on first load
  useEffect(() => {
    if (monthGroups.length === 0 || initializedExpand.current) return;
    initializedExpand.current = true;
    setExpandedGroups(new Set([monthGroups[0].key]));
  }, [monthGroups]);

  const toggleGroup = (key: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const handleOpen = (rec: SavedRecord) => {
    navigate('/stundennachweis', { state: { savedRecord: rec } });
  };

  const handlePdf = async (rec: SavedRecord) => {
    if (rec.pdf_storage_path) {
      const { data, error } = await supabase.storage
        .from('stundennachweise-pdfs')
        .createSignedUrl(rec.pdf_storage_path, 300);
      if (!error && data?.signedUrl) {
        const response = await fetch(data.signedUrl);
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `Stundennachweis_${rec.driver_name.replace(/\s+/g, '_')}_${MONTH_NAMES_DE[rec.month - 1]}_${rec.year}.pdf`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        return;
      }
    }
    exportSavedPDF(rec);
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId || !companyId) return;
    setDeleting(true);
    // Scope by company as well as id: deleting a statutory record by primary key
    // alone leaves the tenant boundary entirely to RLS.
    let outcome: WriteOutcome;
    try {
      outcome = await deleteChecked(supabase, 'saved_stundennachweise', q =>
        q.eq('id', deleteConfirmId).eq('company_id', companyId));
    } catch (error) {
      setDeleting(false);
      setDeleteError(t('doc.deleteFailed', { message: (error as { message?: string }).message ?? '' }));
      return;
    }
    setDeleting(false);
    if (outcome === 'refused') {
      setDeleteError(t('common.writeRefused'));
      return;
    }
    setDeleteConfirmId(null);
    loadArchive();
  };

  const handleDownloadGroup = async (group: MonthGroup) => {
    for (const rec of group.records) {
      await handlePdf(rec);
    }
  };

  const handleDeleteGroupConfirm = async () => {
    if (!deleteGroupKey) return;
    const group = monthGroups.find(g => g.key === deleteGroupKey);
    if (!group) return;
    setDeletingGroup(true);
    setGroupDeleteError('');
    const ids = group.records.map(r => r.id);
    if (!companyId) return;
    let outcome: WriteOutcome;
    try {
      outcome = await deleteChecked(supabase, 'saved_stundennachweise', q =>
        q.in('id', ids).eq('company_id', companyId), ids.length);
    } catch (error) {
      setGroupDeleteError((error as { message?: string }).message ?? '');
      setDeletingGroup(false);
      return;
    }
    setDeletingGroup(false);
    if (outcome === 'refused') {
      // Some of the month may have gone before the rest was refused: show what
      // is really there rather than the list from before.
      setGroupDeleteError(t('common.writeRefused'));
      loadArchive();
      return;
    }
    setDeleteGroupKey(null);
    loadArchive();
  };

  /**
   * One month of the archive as a spreadsheet, for the Steuerberater.
   *
   * THE RULE: the file carries the screen's own figures. The month's hour total
   * and its gross total are the ones `monthGroups` computed for the header above
   * the table, and a row's hours are the same `minsToDecimal(totalMins(rec))`
   * the cell prints — there is no second source for a figure here.
   *
   * It withholds the file while `archiveFailed` is set: a spreadsheet handed to
   * an accountant is a claim, and a refused read is not evidence for one.
   *
   * The seven bucket headers stay German in both UI languages — they are Lohnart
   * names, which `src/i18n/index.ts` puts on the closed domain-vocabulary list,
   * and this sheet has to reconcile with the Stundennachweis PDF beside it. The
   * rest of the headers follow the UI language, because an `exportTableToExcel`
   * dump of a working list satisfies no statutory form. The PDF itself is not
   * touched by any of this.
   */
  const handleExportMonth = (group: MonthGroup) => {
    if (archiveFailed) return;
    const labels: ArchiveExportLabels = {
      sheetTitle:          t('doc.archiveExportSheetTitle', { label: group.label }),
      moduleName:          t('doc.archiveHeading'),
      driver:              t('common.driver'),
      personalnummer:      t('doc.personalnummer'),
      workingDays:         t('doc.workingDays'),
      grundlohn:           t('doc.col.grundlohn'),
      ausgleichUndistributed: t('doc.col.ausgleichUndistributed'),
      nachtarbeit:         t('doc.col.nachtarbeit'),
      nacht04:             t('doc.col.nacht04'),
      samstag:             t('doc.col.samstag'),
      sonntag:             t('doc.col.sonntag'),
      feiertag:            t('doc.col.feiertag'),
      weihnachten:         t('doc.col.weihnachten'),
      totalHours:          t('doc.totalHours'),
      hourlyRate:          t('fleet.hourlyRate'),
      gross:               t('doc.grossExpected'),
      source:              t('doc.source'),
      sourceFahrtenbuch:   t('doc.fahrtenbuch'),
      sourceMonatsplanung: t('doc.badgePlanning'),
      savedAt:             t('doc.savedAt'),
      updatedAt:           t('doc.updatedAt'),
      // The totals row's own label. A figure keyed to the first column throws
      // since #152, because that cell is the row's label and nothing else.
      totalsRow:           t('doc.archiveExportTotalsLine', { count: group.records.length }),
    };
    exportPicker.table('stundennachweisArchive', buildArchiveExportOptions({
      month: group.month,
      year: group.year,
      records: group.records,
      totalMinutes: group.totalMins,
      totalGross: group.totalGross,
      labels,
    }));
  };

  // ── Presentation (phase 5) ────────────────────────────────────────────────
  // Everything above is the screen's logic and is unchanged; everything below
  // only draws it. It adds no arithmetic: a record's hours are the same
  // fmtDec(minsToDecimal(totalMins(rec))) as before, a month's totals are the
  // ones monthGroups computed, and the dates are the same toLocaleDateString
  // calls. A euro amount is only written, through utils/money.ts.

  // A gross the record does not have is "—", as before. formatEuro refuses a
  // value that is not a finite amount; the screen shows such a value as it is
  // rather than going down, as DataTable does for its own currency cells.
  const grossLabel = (amount: number | null | undefined) => {
    if (amount == null) return '—';
    return Number.isFinite(amount) ? formatEuro(amount) : String(amount);
  };

  // ── Confirmation modal for group delete ───────────────────────────────────
  const groupForDelete = deleteGroupKey ? monthGroups.find(g => g.key === deleteGroupKey) : null;
  const groupForMail = mailGroupKey ? monthGroups.find(g => g.key === mailGroupKey) : null;
  const mailSheets = groupForMail ? groupForMail.records.filter(isMailableSheet) : [];

  const archiveColumns: DataTableColumn<SavedRecord>[] = [
    {
      id: 'driver',
      header: t('common.driver'),
      // On a phone the name wraps and the paddings tighten, so a row's three
      // actions stay on screen; the month's gross is in its header there.
      className: 'ps-3 pe-2 sm:min-w-[8.5rem] sm:px-4',
      cell: rec => (
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="font-medium">{rec.driver_name}</span>
          {rec.generation_source === 'fahrtenbuch' && (
            <Badge>{t('doc.fahrtenbuch')}</Badge>
          )}
          {rec.generation_source === 'monatsplanung' && (
            <Badge>{t('doc.badgePlanning')}</Badge>
          )}
          {mailedCurrentSheet(rec.mailed_at, rec.generated_at) && (
            <Badge tone="positive">
              <Mail aria-hidden />
              {t('doc.mailedBadge', { date: new Date(rec.mailed_at as string).toLocaleDateString('de-DE') })}
            </Badge>
          )}
        </span>
      ),
    },
    {
      id: 'personalnummer',
      header: t('doc.personalnummer'),
      hideBelow: 'md',
      className: 'tabular-nums text-fg-muted',
      cell: rec => rec.personalnummer ?? '—',
    },
    {
      id: 'hours',
      header: t('doc.totalHours'),
      kind: 'number',
      className: 'px-2 sm:px-4',
      cell: rec => (
        <>
          {fmtDec(minsToDecimal(totalMins(rec)))} {t('doc.hoursShort')}
        </>
      ),
    },
    {
      id: 'gross',
      header: t('doc.grossExpected'),
      kind: 'number',
      hideBelow: 'sm',
      className: 'px-2 sm:px-4',
      cell: rec => (
        <span className={rec.calculated_salary != null ? undefined : 'text-fg-subtle'}>{grossLabel(rec.calculated_salary)}</span>
      ),
    },
    {
      id: 'workingDays',
      header: t('doc.workingDays'),
      kind: 'number',
      hideBelow: 'sm',
      cell: rec => rec.working_days,
    },
    {
      id: 'savedAt',
      header: t('doc.savedAt'),
      hideBelow: 'lg',
      className: 'whitespace-nowrap tabular-nums text-fg-muted',
      cell: rec => (rec.saved_at ? new Date(rec.saved_at).toLocaleDateString('de-DE') : '—'),
    },
    {
      id: 'updatedAt',
      header: t('doc.updatedAt'),
      hideBelow: 'lg',
      className: 'whitespace-nowrap tabular-nums text-fg-muted',
      cell: rec => (rec.updated_at ? new Date(rec.updated_at).toLocaleDateString('de-DE') : '—'),
    },
  ];

  // Delete stays the last action of a row, so it is never the one a hurried
  // tap lands on first.
  const archiveRowActions = (rec: SavedRecord) => (
    <>
      <Tooltip content={t('doc.open')}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('doc.openRecordAria', { driver: rec.driver_name })}
          onClick={() => handleOpen(rec)}
        >
          <ExternalLink aria-hidden className="rtl:-scale-x-100" />
        </Button>
      </Tooltip>
      <Tooltip content={t('doc.exportPdf')}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('doc.pdfRecordAria', { driver: rec.driver_name })}
          onClick={() => handlePdf(rec)}
        >
          <FileDown aria-hidden />
        </Button>
      </Tooltip>
      {mayEdit && (
        <Tooltip content={t('common.delete')}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="hover:text-critical"
            aria-label={t('doc.deleteRecordAria', { driver: rec.driver_name })}
            onClick={() => { setDeleteError(''); setDeleteConfirmId(rec.id); }}
          >
            <Trash2 aria-hidden />
          </Button>
        </Tooltip>
      )}
    </>
  );

  const renderArchive = () => {
    if (loadingArchive) {
      return (
        <Card aria-busy className="grid gap-3 p-5">
          <p className="sr-only">{t('doc.archiveLoading')}</p>
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
        </Card>
      );
    }
    // Ahead of the empty state on purpose: a refused read reached it before and
    // was drawn as "nothing saved", which is the defect. The retry calls the
    // same loader rather than reloading the page, so an expanded group and the
    // rest of the screen survive a transient failure.
    if (archiveFailed) {
      return (
        <Alert
          tone="critical"
          title={t('doc.archiveLoadFailed')}
          action={
            <Button variant="secondary" size="sm" onClick={() => loadArchive()}>
              <RotateCw aria-hidden />
              {t('ui.table.retry')}
            </Button>
          }
        >
          {t('doc.archiveLoadFailedBody')}
        </Alert>
      );
    }
    if (monthGroups.length === 0) {
      return (
        <Card>
          <EmptyState icon={Clock} title={t('doc.archiveEmpty')} description={t('doc.archiveEmptyHint')} />
        </Card>
      );
    }
    return (
      <div className="grid grid-cols-1 gap-3">
        {monthGroups.map(group => {
          const isExpanded = expandedGroups.has(group.key);
          const Chevron = isExpanded ? ChevronDown : ChevronRight;
          return (
            <Card key={group.key} className="overflow-hidden">
              <div className="flex flex-col gap-3 bg-sunken/60 px-4 py-3 md:flex-row md:items-center">
                <button
                  type="button"
                  onClick={() => toggleGroup(group.key)}
                  aria-expanded={isExpanded}
                  className={cn(
                    'flex min-h-8 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 rounded-control text-start [@media(pointer:coarse)]:min-h-11',
                    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
                  )}
                >
                  <Chevron aria-hidden className="size-4 shrink-0 text-fg-muted rtl:-scale-x-100" />
                  <span className="text-[15px] font-semibold text-fg">{group.label}</span>
                  <Badge tone="brand">
                    {tPlural({ one: 'doc.entryCount.one', other: 'doc.entryCount.other' }, group.records.length)}
                  </Badge>
                  <span className="w-full ps-6 text-[13px] tabular-nums text-fg-muted sm:w-auto sm:ps-0">
                    {t('doc.hoursTotal', { hours: fmtDec(minsToDecimal(group.totalMins)) })}
                    {group.totalGross != null && (
                      <> · {grossLabel(group.totalGross)} {t('doc.gross')}</>
                    )}
                  </span>
                </button>
                <div className="flex flex-wrap items-center gap-2 ps-6 md:ps-0">
                  <Tooltip content={t('doc.downloadAllTitle', { label: group.label })}>
                    <Button variant="secondary" size="sm" onClick={() => handleDownloadGroup(group)}>
                      <Download aria-hidden />
                      {t('doc.downloadAll')}
                      <span className="sr-only"> – {group.label}</span>
                    </Button>
                  </Tooltip>
                  {/* `disabled` is the second wall, not the first: the Alert above
                      replaces the whole list, so no group header renders while the
                      read has failed. It is kept because a later edit that moves
                      this button into the section heading, or draws the groups
                      beside the alert, must not be able to produce a file that
                      claims a month is empty. */}
                  <Tooltip content={t('doc.exportExcelTitle', { label: group.label })}>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={archiveFailed}
                      onClick={() => handleExportMonth(group)}
                    >
                      <FileSpreadsheet aria-hidden />
                      {t('doc.exportExcel')}
                      <span className="sr-only"> – {group.label}</span>
                    </Button>
                  </Tooltip>
                  {mayEdit && group.records.some(isMailableSheet) && (
                    <Tooltip content={t('stn.mail.buttonTitle', { label: group.label })}>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={archiveFailed}
                        onClick={() => setMailGroupKey(group.key)}
                      >
                        <Mail aria-hidden />
                        {t('stn.mail.button')}
                        <span className="sr-only"> – {group.label}</span>
                      </Button>
                    </Tooltip>
                  )}
                  {mayEdit && (
                    <Tooltip content={t('doc.deleteAllTitle', { label: group.label })}>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="text-critical hover:text-critical"
                        onClick={() => { setGroupDeleteError(''); setDeleteGroupKey(group.key); }}
                      >
                        <Trash2 aria-hidden />
                        {t('doc.deleteAll')}
                        <span className="sr-only"> – {group.label}</span>
                      </Button>
                    </Tooltip>
                  )}
                </div>
              </div>
              {isExpanded && (
                <DataTable
                  className="rounded-none border-x-0 border-b-0 shadow-none"
                  caption={t('doc.archiveCaption', { label: group.label })}
                  columns={archiveColumns}
                  rows={group.records}
                  getRowId={rec => rec.id}
                  rowActions={archiveRowActions}
                  rowActionsLabel={t('doc.tableActions')}
                />
              )}
            </Card>
          );
        })}
      </div>
    );
  };

  // ── Main documents view ───────────────────────────────────────────────────
  return (
    // No font-ui on the root: the Trinkgeld and Mietwagen dialogs mounted in it
    // are legacy screens and keep their own type. Each converted block sets it.
    <div>
      <PageHeader title={t('nav.documents')} description={t('doc.headerSubtitle')} actions={<MonthlyDocumentsButton />} />

      <div className="grid grid-cols-1 gap-8">
        <section aria-labelledby="documents-tools-heading" className="grid grid-cols-1 gap-3 font-ui">
          <h2 id="documents-tools-heading" className="text-[15px] font-semibold text-fg">
            {t('doc.toolsHeading')}
          </h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <ToolCard
              icon={Clock}
              title={t('doc.stundennachweis')}
              description={t('doc.stundennachweisDesc')}
              badges={[t('doc.badgeTemplate'), t('doc.badgePdfExport')]}
              onClick={() => navigate('/stundennachweis')}
            />
            <ToolCard
              icon={Receipt}
              title={t('doc.trinkgeldQuittung')}
              description={t('doc.trinkgeldQuittungDesc')}
              badges={[t('doc.badgeTemplate'), t('doc.badgePdfExport')]}
              onClick={() => setIsTrinkgeldModalOpen(true)}
            />
            <ToolCard
              icon={Car}
              title={t('doc.mietwagenauftrag')}
              description={t('doc.mietwagenauftragDesc')}
              badges={[t('doc.badgeTemplate'), t('doc.badgePdfExport')]}
              onClick={() => setIsMietwagenModalOpen(true)}
            />
          </div>
        </section>

        {/* The Gehaltsquittung — its tool card, its archive and its dialog — moved
            to the Gehalter screen on 28.09.2026 at the owner's request, so the
            whole feature lives where a salary is paid. Nothing of it is reachable
            from here any more. */}

        {/* ── Saved Stundennachweise archive ─────────────────────────────────────── */}
        <section aria-labelledby="documents-archive-heading" className="grid grid-cols-1 gap-3 font-ui">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="documents-archive-heading" className="text-[15px] font-semibold text-fg">
              {t('doc.archiveHeading')}
            </h2>
            {!loadingArchive && savedRecords.length > 0 && (
              <Badge tone="brand">
                {tPlural({ one: 'doc.entryCount.one', other: 'doc.entryCount.other' }, savedRecords.length)}
              </Badge>
            )}
          </div>
          {renderArchive()}
        </section>
      </div>

      {/* Single-row delete confirmation. It stays open while the delete runs and
          shows a failure inside itself, as before, so it is not ConfirmDialog
          (which closes on confirm). Escape and a click outside mean Abbrechen,
          and like Abbrechen they wait while a delete is running. */}
      <Dialog
        open={Boolean(deleteConfirmId)}
        onOpenChange={open => {
          if (!open && !deleting) { setDeleteConfirmId(null); setDeleteError(''); }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('doc.confirmDeleteTitle')}</DialogTitle>
            <DialogDescription>{t('doc.confirmDeleteBody')}</DialogDescription>
          </DialogHeader>
          {deleteError && <Alert tone="critical">{deleteError}</Alert>}
          <DialogFooter>
            <Button
              variant="secondary"
              onClick={() => { setDeleteConfirmId(null); setDeleteError(''); }}
              disabled={deleting}
            >
              {t('common.cancel')}
            </Button>
            <Button variant="danger" onClick={handleDeleteConfirm} disabled={deleting}>
              <Trash2 aria-hidden />
              {deleting ? t('common.deleting') : t('common.delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Group delete confirmation, on the same terms. */}
      <Dialog
        open={Boolean(deleteGroupKey && groupForDelete)}
        onOpenChange={open => {
          if (!open && !deletingGroup) { setDeleteGroupKey(null); setGroupDeleteError(''); }
        }}
      >
        <DialogContent className="max-w-md">
          {groupForDelete ? (
            <>
              <DialogHeader>
                <DialogTitle>{t('doc.confirmDeleteGroupTitle')}</DialogTitle>
                <DialogDescription>
                  {/* Split around the bolded label so both languages keep their word order. */}
                  {t('doc.confirmDeleteGroupBefore')}<strong className="font-semibold text-fg">{groupForDelete.label}</strong>{t('doc.confirmDeleteGroupAfter')}
                </DialogDescription>
              </DialogHeader>
              <p className="text-sm text-fg-muted">
                {tPlural(
                  { one: 'doc.confirmDeleteGroupCount.one', other: 'doc.confirmDeleteGroupCount.other' },
                  groupForDelete.records.length,
                )}
              </p>
              {groupDeleteError && <Alert tone="critical">{groupDeleteError}</Alert>}
              <DialogFooter>
                <Button
                  variant="secondary"
                  onClick={() => { setDeleteGroupKey(null); setGroupDeleteError(''); }}
                  disabled={deletingGroup}
                >
                  {t('common.cancel')}
                </Button>
                <Button variant="danger" onClick={() => void handleDeleteGroupConfirm()} disabled={deletingGroup}>
                  <Trash2 aria-hidden />
                  {deletingGroup ? t('common.deleting') : t('doc.deleteAll')}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      {groupForMail && mailSheets.length > 0 && (
        <StundennachweisMailDialog
          periodLabel={groupForMail.label}
          sheets={mailSheets.map(rec => ({ id: rec.id, driverName: rec.driver_name }))}
          skippedCount={groupForMail.records.length - mailSheets.length}
          onClose={() => {
            setMailGroupKey(null);
            if (mailDelivered.current) { mailDelivered.current = false; void loadArchive(); }
          }}
          onSent={() => { mailDelivered.current = true; }}
        />
      )}

      <TrinkgeldQuittungModal isOpen={isTrinkgeldModalOpen} onClose={() => setIsTrinkgeldModalOpen(false)} />
      <MietwagenauftragModal  isOpen={isMietwagenModalOpen} onClose={() => setIsMietwagenModalOpen(false)} />
    </div>
  );
};

/**
 * One document tool: a card that is a single button. Its name is the tool's
 * title and its description is read after it, so the card does not announce
 * its badges as part of its name.
 */
function ToolCard({
  icon: Icon,
  title,
  description,
  badges,
  onClick,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  badges: string[];
  onClick: () => void;
}) {
  const id = useId();
  return (
    <button
      type="button"
      onClick={onClick}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      className={cn(
        'group flex h-full flex-col gap-3 rounded-surface border border-line bg-raised p-5 text-start font-ui text-fg shadow-raised transition-colors',
        'hover:border-brand/60 hover:bg-sunken/40',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
      )}
    >
      <span className="flex items-start justify-between gap-3">
        <span className="flex size-10 items-center justify-center rounded-control bg-brand-soft text-brand-text">
          <Icon aria-hidden className="size-5" />
        </span>
        <ChevronRight aria-hidden className="mt-1 size-4 text-fg-subtle transition-transform motion-safe:group-hover:translate-x-0.5 motion-safe:rtl:group-hover:-translate-x-0.5 rtl:-scale-x-100" />
      </span>
      <span className="grid gap-1">
        <span id={`${id}-title`} className="text-[15px] font-semibold leading-snug text-fg">
          {title}
        </span>
        <span id={`${id}-description`} className="text-[13px] leading-relaxed text-fg-muted">
          {description}
        </span>
      </span>
      <span className="mt-auto flex flex-wrap gap-1.5 pt-1">
        {badges.map(badge => (
          <Badge key={badge}>{badge}</Badge>
        ))}
      </span>
    </button>
  );
}

export default DocumentsPage;
