import React, { useState, useEffect, useMemo } from 'react';
import { Search, Filter, X, Upload, Trash2, Lock, User, Calendar, Eye, ChevronLeft, ChevronRight, Download, FileSpreadsheet, Sparkles } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import { useFahrtenbuch, FahrtenbuchImport, FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import FahrtenbuchImportModal, { DriverOption, CarOption } from './FahrtenbuchImportModal';
import { exportFahrtenbuch } from '../utils/fahrtenbuchExport';
import { useColumnPickerExport } from '../contexts/ExportPickerContext';
import { buildFahrtenlisteExport } from '../utils/tableExportRows';
import { useExportChrome } from '../hooks/useExportChrome';
import { useTranslation } from '../contexts/LanguageContext';
import type { TranslationKey } from '../i18n';
import { protectingNoteTypeKeys } from '../utils/noteTypeLabelKeys';
import type { ProtectedTripLink } from '../utils/protectedTrips';
import { SimulatedBadge, SimulatedNotice } from './simulatedRides/SimulatedBadge';
import { UberPullBadge } from './UberPullBadge';
import { pulledCancellationLabelKey } from '../lib/uberTripsOutcomeLabels';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Field,
  Input,
  KpiCard,
  NativeSelect,
  Tooltip,
  cn,
  formatEuro,
  type DataTableColumn,
} from './ui';

interface Props {
  drivers: DriverOption[];
  cars: CarOption[];
}

const MONTH_KEYS: readonly TranslationKey[] = [
  'doc.month.january', 'doc.month.february', 'doc.month.march',     'doc.month.april',
  'doc.month.may',     'doc.month.june',     'doc.month.july',      'doc.month.august',
  'doc.month.september', 'doc.month.october', 'doc.month.november', 'doc.month.december',
];

// The record keys are `plausibility_status` values stored on the trip — data, so
// they stay as they are. Only the labels follow the UI language; they hold
// TranslationKeys resolved with t() at the call site. The keys cover the whole
// CHECK on the column (named in `src/i18n/storedCodeLabels.test.ts`, not here,
// because `readers.test.ts` counts every file naming the table as a reader),
// and that test fails when they stop doing so: until
// 01.12.2026 `planned_reassignment` was missing. Applying a month plan writes
// it on every trip of the run that is not cancelled, whether or not the driver
// changed, so every such trip showed the raw code in every language and the
// filter below could not select one.
export const STATUS_LABEL_KEYS: Record<string, TranslationKey> = {
  pending:   'imp.trips.status.pending',
  ok:        'imp.trips.status.ok',
  uncovered: 'imp.trips.status.uncovered',
  overlap:   'imp.trips.status.overlap',
  canceled:  'imp.trips.status.canceled',
  planned_reassignment: 'imp.trips.status.planned_reassignment',
};
// How each status is drawn (phase 5). A status always carries its word, from
// STATUS_LABEL_KEYS above; the tone only adds colour. A status the map does not
// know is drawn neutral, as the old map fell back to its 'pending' colours.
// `planned_reassignment` is neutral: the trip's driver was set on purpose by an
// applied month plan, so it is neither a problem to fix (caution, critical) nor
// the plausibility check's own OK (positive).
export const STATUS_TONE: Record<string, 'neutral' | 'positive' | 'caution' | 'critical'> = {
  pending:   'neutral',
  ok:        'positive',
  uncovered: 'caution',
  overlap:   'critical',
  canceled:  'critical',
  planned_reassignment: 'neutral',
};

const FahrtenbuchTripsView: React.FC<Props> = ({ drivers, cars }) => {
  const { isAdmin, isSuperAdmin } = useAuth();
  const navigate = useNavigate();
  const { success, error: showError } = useToast();
  const { t } = useTranslation();
  const exportPicker = useColumnPickerExport();
  const exportChrome = useExportChrome();
  const {
    imports, trips, protectedTrips,
    loadingImports, loadingTrips,
    fetchImports, fetchTrips, deleteImport,
  } = useFahrtenbuch();

  const [showImportModal, setShowImportModal] = useState(false);
  const [selectedImportId, setSelectedImportId] = useState<string | 'all'>('all');
  const [filterMonth, setFilterMonth] = useState<number>(new Date().getMonth() + 1);
  const [filterYear,  setFilterYear]  = useState<number>(new Date().getFullYear());
  const [filterDriver, setFilterDriver] = useState('');
  const [filterPlate,  setFilterPlate]  = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  // Only the trips a note protects (geschützte Fahrten).
  const [onlyProtected, setOnlyProtected] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(100);
  /*
    The screen had no failure state, and `useFahrtenbuch.fetchTrips` has no catch
    of its own: it is `try { … } finally { setLoadingTrips(false) }`, and the
    effect below called it bare. So a failed read was an unhandled rejection,
    `trips` kept its previous value, and a month change whose read failed left the
    PREVIOUS month's rides on screen under the new month's name — with the
    statutory Fahrtenbuch download beside them, which would then have stamped that
    month onto the wrong rides. CLAUDE.md: a figure whose load failed is not shown
    or exported, and a stale figure counts as failed.
  */
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    fetchImports();
  }, [fetchImports]);

  useEffect(() => {
    setLoadFailed(false);
    if (selectedImportId === 'all') {
      fetchTrips(undefined, filterMonth, filterYear).catch(() => setLoadFailed(true));
    } else {
      fetchTrips(selectedImportId).catch(() => setLoadFailed(true));
    }
  }, [selectedImportId, filterMonth, filterYear, fetchTrips]);

  const handleAnzeigen = (imp: FahrtenbuchImport) => {
    setFilterMonth(imp.month);
    setFilterYear(imp.year);
    setSelectedImportId(imp.id);
  };

  // Reset page when filters change
  useEffect(() => { setPage(0); }, [searchTerm, filterDriver, filterPlate, filterStatus, onlyProtected, selectedImportId, filterMonth, filterYear]);

  const filteredTrips = useMemo(() => {
    return trips.filter(trip => {
      const matchSearch = !searchTerm || (
        trip.original_driver_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        trip.assigned_driver_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        (trip.car_identifier || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
        (trip.route_start || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
        (trip.route_end || '').toLowerCase().includes(searchTerm.toLowerCase())
      );
      const matchDriver = !filterDriver || trip.original_driver_name === filterDriver || trip.assigned_driver_name === filterDriver;
      const matchPlate  = !filterPlate  || (trip.car_identifier || '').toLowerCase().includes(filterPlate.toLowerCase());
      const matchStatus = !filterStatus
        || (filterStatus === 'active' ? !trip.is_canceled : trip.plausibility_status === filterStatus);
      const matchProtected = !onlyProtected || protectedTrips.has(trip.id);
      return matchSearch && matchDriver && matchPlate && matchStatus && matchProtected;
    });
  }, [trips, protectedTrips, searchTerm, filterDriver, filterPlate, filterStatus, onlyProtected]);

  const uniqueDrivers = useMemo(() =>
    [...new Set(trips.map(trip => trip.original_driver_name))].sort(), [trips]);

  const uniquePlates = useMemo(() =>
    [...new Set(trips.map(trip => trip.car_identifier).filter(Boolean))].sort() as string[], [trips]);

  // The same file uploaded again: the importer refuses it and offers this.
  const handleOpenExistingImport = (importId: string) => {
    setShowImportModal(false);
    const imp = imports.find(i => i.id === importId);
    if (imp) handleAnzeigen(imp);
    else setSelectedImportId(importId);
  };

  const handleImported = (importId: string) => {
    setShowImportModal(false);
    setSelectedImportId(importId);
    fetchImports();
    fetchTrips(importId);
    success(t('imp.trips.toastImportedTitle'), t('imp.trips.toastImportedBody'));
  };

  const handleDeleteImport = async (id: string) => {
    setDeleting(true);
    try {
      await deleteImport(id);
      setConfirmDeleteId(null);
      if (selectedImportId === id) {
        setSelectedImportId('all');
        fetchTrips(undefined, filterMonth, filterYear);
      }
      success(t('imp.trips.toastDeletedTitle'), t('imp.trips.toastDeletedBody'));
    } catch (err: any) {
      showError(t('common.error'), t('imp.trips.errDelete', { message: err.message || t('imp.error.unknown') }));
    } finally {
      setDeleting(false);
    }
  };

  const totalPrice = filteredTrips.reduce((sum, trip) => sum + trip.price_amount, 0);
  const totalTip   = filteredTrips.reduce((sum, trip) => sum + trip.tip_amount, 0);
  const canceledCount = filteredTrips.filter(trip => trip.is_canceled).length;
  const activeCount   = filteredTrips.length - canceledCount;

  const totalPages = Math.max(1, Math.ceil(filteredTrips.length / pageSize));
  const safePage   = Math.min(page, totalPages - 1);
  const pageTrips  = filteredTrips.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const showFrom   = filteredTrips.length > 0 ? safePage * pageSize + 1 : 0;
  const showTo     = Math.min((safePage + 1) * pageSize, filteredTrips.length);

  // Falls back to the raw stored status so an unmapped value stays visible.
  const statusLabel = (status: string): string => {
    const labelKey = STATUS_LABEL_KEYS[status];
    return labelKey ? t(labelKey) : status;
  };

  // A cancelled trip the Uber pull stored says who cancelled it.
  const tripStatusLabel = (trip: FahrtenbuchTrip): string => {
    const pulled = trip.plausibility_status === 'canceled' ? pulledCancellationLabelKey(trip) : null;
    return pulled ? t(pulled) : statusLabel(trip.plausibility_status);
  };

  /** The import the toolbar's two downloads read their month and year from. */
  const selectedImport = () =>
    selectedImportId !== 'all'
      ? imports.find(i => i.id === selectedImportId)
      : imports.find(i => i.month === filterMonth && i.year === filterYear);

  /**
   * The Fahrtenliste: the ride log in the 18 columns of the Uber Fahrtenbuch,
   * as a quick read. **It is not the Fahrtenbuch export.** That button beside it
   * stays behind the Finalization checks; this one is the same shape with the
   * assigned driver (else the original) in `Fahrername`, and no gate. It carries
   * no Zeitquelle, Status or Storniert, and no SIMULIERT marker (a known open
   * gap, left for a separate pass).
   *
   * It exports `filteredTrips`, never `pageTrips`: the hook loads every trip of
   * the month through its batched `while (true)` loop, and the paging below is
   * pure client-side slicing, so a file of one page would silently omit rides.
   */
  const handleExportFahrtenliste = () => {
    const imp = selectedImport();
    const month = imp?.month ?? filterMonth;
    const year = imp?.year ?? filterYear;

    try {
      exportPicker.table('fahrtenliste', buildFahrtenlisteExport({
        trips: filteredTrips,
        year,
        month,
        labels: {
          sheetTitle: t('imp.export.sheetTitle'),
          chrome: exportChrome,
        },
      }));
    } catch (err: any) {
      // A throw in an onClick with no error boundary produces no file and no
      // message at all.
      showError(t('ui.export.failed'), err?.message || t('imp.error.unknown'));
    }
  };

  // ── Presentation (phase 5) ────────────────────────────────────────────────
  // Everything above is unchanged: the imports and trips the hook loads, the
  // filters, the totals, the paging and the import delete — but for the
  // `loadFailed` lines, `selectedImport()` and `handleExportFahrtenliste` added
  // with the Fahrtenliste export. Below only draws them. The Fahrtenbuch download
  // keeps its onClick as it was, except that the three-expression `imp` lookup it
  // held inline is now `selectedImport()` — it still picks the import and hands
  // the trips to exportFahrtenbuch (utils/fahrtenbuchExport, untouched) — and
  // deleting an import is still offered to admins only.
  //
  // Euro amounts are written through utils/money.ts. toLocaleString with only
  // a minimum of two fraction digits printed a float sum with three
  // ("20.990,855 €"), and the phone cards wrote a US decimal point.
  const euro = (amount: number) => (Number.isFinite(amount) ? formatEuro(amount) : String(amount));
  /** The "Geschützt" badge of a trip a note protects, naming the note type(s). */
  const protectedBadge = (links: readonly ProtectedTripLink[] | undefined) => {
    if (!links || links.length === 0) return null;
    const types = protectingNoteTypeKeys(links).map(key => t(key)).join(', ');
    return (
      <Badge tone="positive">
        {types ? t('protectedTrips.badgeWithType', { type: types }) : t('protectedTrips.badge')}
      </Badge>
    );
  };
  const importLabel = (imp: FahrtenbuchImport) => `${t(MONTH_KEYS[imp.month - 1])} ${imp.year}`;

  const tripColumns: DataTableColumn<FahrtenbuchTrip>[] = [
    {
      id: 'date',
      header: t('common.date'),
      className: 'whitespace-nowrap font-medium tabular-nums',
      cell: trip => (
        <span className="inline-flex flex-wrap items-center gap-2">
          {format(new Date(trip.trip_date), 'dd.MM.yyyy')}
          {trip.is_simulated ? <SimulatedBadge /> : null}
          {protectedBadge(protectedTrips.get(trip.id))}
        </span>
      ),
    },
    {
      id: 'start',
      header: t('imp.th.start'),
      className: 'whitespace-nowrap tabular-nums',
      cell: trip => (trip.start_time ? trip.start_time.slice(0,5) : '—'),
    },
    {
      id: 'end',
      header: t('imp.th.end'),
      className: 'whitespace-nowrap tabular-nums',
      cell: trip => (trip.end_time ? trip.end_time.slice(0,5) : '—'),
    },
    {
      id: 'originalDriver',
      header: t('imp.th.originalDriver'),
      className: 'whitespace-nowrap',
      cell: trip => (
        <span className="inline-flex items-center gap-1.5">
          <User aria-hidden className="size-3.5 text-fg-subtle" />
          {trip.original_driver_name}
        </span>
      ),
    },
    {
      id: 'assignedDriver',
      header: t('imp.trips.th.assignedDriver'),
      hideBelow: 'lg',
      className: 'whitespace-nowrap',
      cell: trip => {
        const sameDriver = trip.original_driver_name === trip.assigned_driver_name;
        return (
          <span className={sameDriver ? 'text-fg-subtle' : 'font-medium text-brand-text'}>
            {sameDriver ? '—' : trip.assigned_driver_name}
          </span>
        );
      },
    },
    {
      id: 'plate',
      header: t('imp.th.plate'),
      hideBelow: 'md',
      className: 'whitespace-nowrap text-fg-muted',
      cell: trip => trip.car_identifier || '—',
    },
    {
      id: 'fare',
      header: t('imp.trips.th.fare'),
      kind: 'number',
      className: 'font-medium',
      cell: trip => euro(trip.price_amount),
    },
    {
      id: 'tip',
      header: t('imp.th.tip'),
      kind: 'number',
      hideBelow: 'lg',
      className: 'text-fg-muted',
      cell: trip => (trip.tip_amount > 0 ? euro(trip.tip_amount) : '—'),
    },
    {
      id: 'pickup',
      header: t('imp.trips.th.pickup'),
      hideBelow: 'lg',
      className: 'max-w-32 truncate text-fg-muted',
      cell: trip => trip.route_start || '—',
    },
    {
      id: 'destination',
      header: t('imp.trips.th.destination'),
      hideBelow: 'lg',
      className: 'max-w-32 truncate text-fg-muted',
      cell: trip => trip.route_end || '—',
    },
    {
      id: 'status',
      header: t('common.status'),
      hideBelow: 'sm',
      cell: trip => <Badge tone={STATUS_TONE[trip.plausibility_status] ?? 'neutral'}>{tripStatusLabel(trip)}</Badge>,
    },
    {
      id: 'locked',
      header: <span className="sr-only">{t('imp.trips.immutableTitle')}</span>,
      hideBelow: 'md',
      cell: () => (
        <Tooltip content={t('imp.trips.immutableTitle')}>
          <span tabIndex={0} className="inline-flex rounded-sm text-fg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
            <Lock aria-label={t('imp.trips.immutableTitle')} role="img" className="size-3.5" />
          </span>
        </Tooltip>
      ),
    },
  ];

  const importButton = (label: string, size?: 'sm') => (
    <Button size={size} onClick={() => setShowImportModal(true)}>
      <Upload aria-hidden /> {label}
    </Button>
  );

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="flex flex-wrap items-end gap-3 font-ui">
        <div className="relative min-w-48 flex-1">
          <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
          <Input
            type="text"
            aria-label={t('common.search')}
            placeholder={t('imp.trips.searchPlaceholder')}
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            className="ps-9"
          />
        </div>

        {/* Import selector */}
        <NativeSelect
          aria-label={t('imp.trips.importSelectLabel')}
          containerClassName="w-full sm:w-auto sm:min-w-[180px]"
          value={selectedImportId}
          onChange={e => setSelectedImportId(e.target.value)}
        >
          <option value="all">{t('imp.trips.allImports')}</option>
          {imports.map(imp => (
            <option key={imp.id} value={imp.id}>
              {imp.is_simulated ? `${t('simrides.badge')} · ` : ''}{t(MONTH_KEYS[imp.month - 1])} {imp.year} — {imp.file_name.slice(0, 20)}
            </option>
          ))}
        </NativeSelect>

        {selectedImportId === 'all' && (
          <>
            <NativeSelect aria-label={t('common.month')} containerClassName="w-[calc(50%-0.375rem)] sm:w-36" value={filterMonth} onChange={e => setFilterMonth(Number(e.target.value))}>
              {MONTH_KEYS.map((monthKey, i) => <option key={monthKey} value={i + 1}>{t(monthKey)}</option>)}
            </NativeSelect>
            <NativeSelect aria-label={t('imp.trips.yearLabel')} containerClassName="w-[calc(50%-0.375rem)] sm:w-28" value={filterYear} onChange={e => setFilterYear(Number(e.target.value))}>
              {[2024, 2025, 2026, 2027].map(y => <option key={y} value={y}>{y}</option>)}
            </NativeSelect>
          </>
        )}

        <Button
          variant="secondary"
          aria-pressed={showFilters}
          className={cn(showFilters && 'border-brand/60 bg-brand-soft text-brand-text hover:bg-brand-soft')}
          onClick={() => setShowFilters(!showFilters)}
        >
          <Filter aria-hidden /> {t('imp.trips.filter')}
        </Button>

        {/* Both downloads are withheld while the read failed or is still running:
            until it finishes, `trips` still holds the PREVIOUS month's rides, and
            the Fahrtenbuch is a statutory document that would be stamped with the
            month now selected. Withholding a wrong document, never changing one.
            The `imp` lookup both buttons need is `selectedImport()` above — the
            same three expressions this onClick used inline, extracted so the two
            downloads cannot come to disagree about which import they name. */}
        {trips.length > 0 && !loadFailed && !loadingTrips && (
          <Button
            variant="secondary"
            onClick={() => {
              const imp = selectedImport();
              exportFahrtenbuch({
                trips,
                month: imp?.month ?? filterMonth,
                year: imp?.year ?? filterYear,
                importFileName: imp?.file_name,
                sourceColumns: imp?.source_columns_json,
                sourceSheetName: imp?.source_sheet_name,
              });
            }}
          >
            <Download aria-hidden /> {t('imp.trips.downloadFahrtenbuch')}
          </Button>
        )}

        {filteredTrips.length > 0 && !loadFailed && !loadingTrips && (
          <Button variant="secondary" onClick={handleExportFahrtenliste}>
            <FileSpreadsheet aria-hidden /> {t('imp.export.download')}
          </Button>
        )}

        {importButton(t('imp.trips.import'))}

        {/* The generator's only output is an import in this book, so it is
            offered beside Import. The page it opens gates itself on the
            documents page right, exactly as the import does in the database. */}
        <Button variant="secondary" onClick={() => navigate('/monatsplan?art=simuliert&from=fahrtenbuch')}>
          <Sparkles aria-hidden /> {t('simrides.entry.link')}
        </Button>
      </div>

      {loadFailed && (
        <Alert tone="critical" title={t('imp.trips.loadFailed')}>
          {t('imp.trips.loadFailedBody')}
        </Alert>
      )}

      {/* Extra filters */}
      {showFilters && (
        <Card className="grid grid-cols-1 items-end gap-4 p-4 font-ui sm:grid-cols-3">
          <Field label={t('common.driver')}>
            <NativeSelect value={filterDriver} onChange={e => setFilterDriver(e.target.value)}>
              <option value="">{t('common.allDrivers')}</option>
              {uniqueDrivers.map(d => <option key={d} value={d}>{d}</option>)}
            </NativeSelect>
          </Field>
          <Field label={t('imp.trips.plate')}>
            <NativeSelect value={filterPlate} onChange={e => setFilterPlate(e.target.value)}>
              <option value="">{t('imp.trips.allPlates')}</option>
              {uniquePlates.map(p => <option key={p} value={p}>{p}</option>)}
            </NativeSelect>
          </Field>
          <Field label={t('common.status')}>
            <NativeSelect value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
              <option value="">{t('imp.trips.allStatuses')}</option>
              <option value="active">{t('imp.trips.onlyActive')}</option>
              {Object.entries(STATUS_LABEL_KEYS).map(([status, labelKey]) => (
                <option key={status} value={status}>{t(labelKey)}</option>
              ))}
            </NativeSelect>
          </Field>
          <Checkbox
            label={t('protectedTrips.filter.only')}
            checked={onlyProtected}
            onChange={e => setOnlyProtected(e.target.checked)}
          />
          {(filterDriver || filterPlate || filterStatus || onlyProtected) && (
            <div className="sm:col-span-3">
              <Button variant="ghost" size="sm" className="-ms-2" onClick={() => { setFilterDriver(''); setFilterPlate(''); setFilterStatus(''); setOnlyProtected(false); }}>
                <X aria-hidden /> {t('imp.trips.reset')}
              </Button>
            </div>
          )}
        </Card>
      )}

      {/* Imports list (when "all") */}
      {selectedImportId === 'all' && imports.length > 0 && (
        <section aria-labelledby="fahrtenbuch-imports-heading" className="grid grid-cols-1 gap-2 font-ui">
          <h2 id="fahrtenbuch-imports-heading" className="text-[13px] font-semibold text-fg-muted">{t('imp.trips.importedFahrtenbuecher')}</h2>
          {imports.map(imp => (
            <div key={imp.id} className="flex flex-col gap-3 rounded-control border border-line bg-raised px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-start gap-3">
                <Calendar aria-hidden className="mt-0.5 size-4 shrink-0 text-brand-text" />
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
                    {t(MONTH_KEYS[imp.month - 1])} {imp.year}
                    {imp.is_simulated ? <SimulatedBadge /> : null}
                    {imp.source === 'uber_pull' ? <UberPullBadge /> : null}
                  </p>
                  <p className="break-words text-xs tabular-nums text-fg-muted">
                    {imp.file_name} · {t('imp.trips.tripCount', { count: imp.row_count })} ·{' '}
                    {format(new Date(imp.imported_at), 'dd.MM.yyyy HH:mm')}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 ps-7 sm:ps-0">
                <Button variant="secondary" size="sm" onClick={() => handleAnzeigen(imp)}>
                  <Eye aria-hidden /> {t('imp.trips.view')}
                  <span className="sr-only"> – {importLabel(imp)}</span>
                </Button>
                {(isAdmin || isSuperAdmin) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-critical hover:text-critical"
                    onClick={() => setConfirmDeleteId(imp.id)}
                  >
                    <Trash2 aria-hidden /> {t('common.delete')}
                    <span className="sr-only"> – {importLabel(imp)}</span>
                  </Button>
                )}
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Summary bar. The totals are the ones computed above. */}
      {filteredTrips.length > 0 && (
        <div className="grid grid-cols-2 gap-3 font-ui sm:grid-cols-4">
          <KpiCard
            label={t('imp.trips.cardTotal')}
            value={String(filteredTrips.length)}
            caption={canceledCount > 0 ? t('imp.trips.activeAndCanceled', { active: activeCount, canceled: canceledCount }) : undefined}
          />
          <KpiCard label={t('imp.trips.cardTotalPrice')} value={euro(totalPrice)} />
          <KpiCard label={t('imp.trips.cardTotalTip')} value={euro(totalTip)} />
          <KpiCard
            label={t('imp.trips.cardPage')}
            value={`${showFrom}\u2013${showTo}`}
            caption={t('imp.trips.ofTotal', { count: filteredTrips.length })}
          />
        </div>
      )}

      {/* Trips table */}
      {loadingImports || loadingTrips ? (
        <DataTable caption={t('imp.trips.tableCaption')} columns={tripColumns} rows={[]} getRowId={trip => trip.id} loading />
      ) : filteredTrips.length === 0 ? (
        <Card className="font-ui">
          <EmptyState
            icon={Upload}
            title={imports.length === 0 ? t('imp.trips.emptyNoImport') : t('imp.trips.emptyNoTrips')}
            description={imports.length === 0 ? t('imp.trips.emptyHintImport') : t('imp.trips.emptyHintSelect')}
            action={imports.length === 0 ? importButton(t('imp.trips.importFahrtenbuch'), 'sm') : undefined}
          />
        </Card>
      ) : (
        <>
          {filteredTrips.some(trip => trip.is_simulated) ? <SimulatedNotice /> : null}
          {/* Desktop table */}
          <DataTable
            className="hidden md:block"
            caption={t('imp.trips.tableCaption')}
            columns={tripColumns}
            rows={pageTrips}
            getRowId={trip => trip.id}
            density="compact"
          />

          {/* Mobile cards: the same fields as before, on a phone */}
          <ul className="grid grid-cols-1 gap-3 font-ui md:hidden">
            {pageTrips.map(trip => {
              return (
                <li key={trip.id} className={cn('grid gap-3 rounded-surface border border-line bg-raised p-4 shadow-raised', trip.is_canceled && 'opacity-70')}>
                  {/* A badge never wraps, and the month plan's status is the longest: when it
                      and the date do not fit side by side it moves below the date, rather
                      than squeezing the date under it or pushing the card off the screen. */}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 basis-28">
                      <p className="font-semibold tabular-nums text-fg">
                        {format(new Date(trip.trip_date), 'dd.MM.yyyy')}
                        {trip.start_time && trip.end_time ? ` · ${trip.start_time.slice(0,5)}–${trip.end_time.slice(0,5)}` : ''}
                      </p>
                      <p className="mt-0.5 flex items-center gap-1 text-sm text-fg-muted">
                        <User aria-hidden className="size-3 shrink-0" /> {trip.original_driver_name}
                      </p>
                    </div>
                    <div className="ms-auto flex flex-col items-end gap-1">
                      <Badge tone={STATUS_TONE[trip.plausibility_status] ?? 'neutral'}>{tripStatusLabel(trip)}</Badge>
                      {trip.is_simulated ? <SimulatedBadge /> : null}
                      {protectedBadge(protectedTrips.get(trip.id))}
                    </div>
                  </div>
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                    <div><dt className="inline text-fg-muted">{t('imp.trips.plate')}: </dt><dd className="inline text-fg">{trip.car_identifier || '—'}</dd></div>
                    <div><dt className="inline text-fg-muted">{t('imp.trips.price')}: </dt><dd className="inline tabular-nums text-fg">{euro(trip.price_amount)}</dd></div>
                    {trip.route_start && <div><dt className="inline text-fg-muted">{t('imp.trips.from')}: </dt><dd className="inline text-fg">{trip.route_start}</dd></div>}
                    {trip.route_end   && <div><dt className="inline text-fg-muted">{t('imp.trips.to')}: </dt><dd className="inline text-fg">{trip.route_end}</dd></div>}
                  </dl>
                </li>
              );
            })}
          </ul>

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 font-ui">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs tabular-nums text-fg-muted">
                  {t('imp.trips.paginationRange', { from: showFrom, to: showTo, total: filteredTrips.length })}
                </span>
                <NativeSelect
                  aria-label={t('imp.trips.pageSizeLabel')}
                  containerClassName="w-40"
                  value={pageSize}
                  onChange={e => { setPageSize(Number(e.target.value)); setPage(0); }}
                >
                  {[50, 100, 200, 500].map(n => (
                    <option key={n} value={n}>{t('imp.trips.perPage', { count: n })}</option>
                  ))}
                </NativeSelect>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setPage(p => Math.max(0, p - 1))}
                  disabled={safePage === 0}
                >
                  <ChevronLeft aria-hidden className="rtl:-scale-x-100" /> {t('common.back')}
                </Button>
                <span className="px-3 text-xs font-medium tabular-nums text-fg">
                  {safePage + 1} / {totalPages}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
                  disabled={safePage >= totalPages - 1}
                >
                  {t('imp.next')} <ChevronRight aria-hidden className="rtl:-scale-x-100" />
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Delete confirm. It stays open while the import is deleted, and
          closing it is refused meanwhile, as the old one's disabled
          Abbrechen refused it; Escape and a click outside mean Abbrechen. */}
      <Dialog
        open={Boolean(confirmDeleteId)}
        onOpenChange={open => { if (!open && !deleting) setConfirmDeleteId(null); }}
      >
        <DialogContent className="max-w-md">
          {confirmDeleteId && (() => {
            const targetImport = imports.find(i => i.id === confirmDeleteId);
            return (
              <>
                <DialogHeader>
                  <DialogTitle>{t('imp.trips.deleteConfirmTitle')}</DialogTitle>
                  {targetImport && (
                    <DialogDescription>
                      {t(MONTH_KEYS[targetImport.month - 1])} {targetImport.year} — {targetImport.file_name} ({t('imp.trips.tripCount', { count: targetImport.row_count })})
                    </DialogDescription>
                  )}
                </DialogHeader>
                <Alert tone="critical">
                  {t('imp.trips.deleteConfirmBody')}
                </Alert>
                <DialogFooter>
                  <Button
                    variant="secondary"
                    onClick={() => setConfirmDeleteId(null)}
                    disabled={deleting}
                  >
                    {t('common.cancel')}
                  </Button>
                  <Button
                    variant="danger"
                    onClick={() => handleDeleteImport(confirmDeleteId)}
                    disabled={deleting}
                  >
                    <Trash2 aria-hidden />
                    {deleting ? t('common.deleting') : t('imp.trips.deleteForever')}
                  </Button>
                </DialogFooter>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Import modal */}
      <FahrtenbuchImportModal
        isOpen={showImportModal}
        onClose={() => setShowImportModal(false)}
        onImported={handleImported}
        onOpenExistingImport={handleOpenExistingImport}
        drivers={drivers}
        cars={cars}
        existingImports={imports}
        onDeleteImport={deleteImport}
      />
    </div>
  );
};

export default FahrtenbuchTripsView;
