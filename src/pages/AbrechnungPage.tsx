import { useState, useEffect, useRef, type ReactNode } from 'react';
import {
  AlertCircle,
  Calendar,
  CalendarRange,
  CheckCircle2,
  CircleDashed,
  Copy,
  DollarSign,
  Download,
  FileText,
  Filter,
  Fuel,
  HandCoins,
  Minus,
  Receipt as ReceiptIcon,
  RotateCw,
  Mail,
  TrendingDown,
  TrendingUp,
  User,
  type LucideIcon,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useToast } from '../contexts/ToastContext';
import { useTheme } from '../contexts/ThemeContext';
import { format } from 'date-fns';
import { getWeeksOfMonth, getBusinessMonthRange, getBusinessWeeksForMonth } from '../utils/weekCalculations';
import html2canvas from 'html2canvas';
import { useColumnPickerExport } from '../contexts/ExportPickerContext';
import { sendAbrechnungMail } from '../lib/sendDocumentClient';
import {
  nothingToSend,
  planRecipients,
  type RecipientDriver,
  type RecipientPlan,
} from '../utils/driverRecipients';
import { buildAbrechnungExport } from '../utils/tableExportRows';
import { useExportChrome } from '../hooks/useExportChrome';
import { useTranslation } from '../contexts/LanguageContext';
import { useCompanyScope } from '../hooks/useCompanyScope';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { formatCentsForInput, formatCentsForNumeric, parseGermanAmountToCents, toCents } from '../utils/money';
import {
  defaultHandoverCents,
  deriveHandover,
  indexWeeklyHandovers,
  allocateMonthlyHandover,
  hasWeeklyHandoverAmount,
  monthlyGivenCents,
  sumGivenCents,
  weeklyGivenCents,
  type HandoverKey,
  type HandoverRecord,
  type HandoverState,
} from '../utils/abrechnungHandover';
import {
  Alert,
  Badge,
  Button,
  Card,
  cn,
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
  formatEuro,
  Input,
  formatNumber,
  PageHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  type DataTableColumn,
} from '../components/ui';

interface WeeklyAbrechnung {
  year: number;
  month: number;
  week_number: number;
  driver_name: string;
  anzahl_belege: number;
  ausgegebene_bargeld: number;
  bargeld: number;
  bar_zuruck: number;
}

interface MonthlyAbrechnung {
  year: number;
  month: number;
  driver_name: string;
  anzahl_belege: number;
  ausgegebene_bargeld: number;
  bargeld: number;
  bar_zuruck: number;
  week_count: number;
}

interface DetailedAbrechnungData {
  driverName: string;
  weekNumber: number;
  weekStartDate: string;
  weekEndDate: string;
  totalCash: number;
  anzahlBelege: number;
  sumBelege: number;
  difference: number;
  tankenBrutto: number;
  umsatzNetto: number;
}

type ViewMode = 'weekly' | 'monthly';

// Stays German: this array also builds the filename of the exported Abrechnung
// image (`abrechnung-<fahrer>-<monat>-<jahr>.png`). A filename that shifted with
// the UI language would give the same period two different names across users.
const MONTH_NAMES = [
  'Januar', 'Februar', 'März', 'April', 'Mai', 'Juni',
  'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'
];

export function AbrechnungPage() {
  const { t } = useTranslation();
  const exportPicker = useColumnPickerExport();
  const exportChrome = useExportChrome();
  const [viewMode, setViewMode] = useState<ViewMode>('weekly');
  const [weeklyData, setWeeklyData] = useState<WeeklyAbrechnung[]>([]);
  const [monthlyData, setMonthlyData] = useState<MonthlyAbrechnung[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear());
  const [selectedMonth, setSelectedMonth] = useState(new Date().getMonth() + 1);
  const [selectedDriver, setSelectedDriver] = useState<string>('all');
  const [selectedWeek, setSelectedWeek] = useState<number | 'all'>('all');
  const [detailModalData, setDetailModalData] = useState<DetailedAbrechnungData | null>(null);
  const [drivers, setDrivers] = useState<string[]>([]);
  const [availableWeeks, setAvailableWeeks] = useState<number[]>([]);
  const { showToast } = useToast();
  const { isDark } = useTheme();
  const shareableCardRef = useRef<HTMLDivElement>(null);
  const [isSharing, setIsSharing] = useState(false);

  /**
   * The hand-over record: which driver gave the cash back, and how much.
   *
   * A record only (owner, 19.10.2026): nothing here touches the Bargeldbestand,
   * which already counts a driver's cash as in the till from the day it is dated.
   * The rows are the month's weekly records; the weekly table looks one up by the
   * identity the Abrechnung itself uses, the monthly table sums them. Their
   * status is derived (utils/abrechnungHandover.ts), never stored.
   */
  const { can } = useCompanyScope();
  const { effectiveCompanyId } = useSuperAdmin();
  // The Abrechnung is built on `income`, and so is the table's write policy.
  const canRecordHandover = can('income', 'edit') && effectiveCompanyId !== null;
  const [handovers, setHandovers] = useState<HandoverRecord[]>([]);
  const [handoverTarget, setHandoverTarget] = useState<{ key: HandoverKey; state: HandoverState } | null>(null);
  const [handoverText, setHandoverText] = useState('');
  const [handoverSaving, setHandoverSaving] = useState(false);
  const [handoverError, setHandoverError] = useState<string | null>(null);
  /** The monthly view's handover: one amount for the month, split over the driver's weeks on save. */
  const [handoverMonth, setHandoverMonth] = useState<{
    driverName: string;
    state: HandoverState;
    weeks: Array<{ week_number: number; dueCents: number; givenCents: number | null }>;
  } | null>(null);

  /**
   * The company's drivers with their ids and addresses.
   *
   * The Abrechnung itself carries **no driver id** — its rows name a driver and
   * nothing else — so mailing one means matching a name against this list.
   * `planRecipients` does that matching and refuses an ambiguous name rather than
   * picking a match, because two drivers can share a name and the cost of
   * guessing is one driver's figures in another person's inbox.
   */
  const [driverRecords, setDriverRecords] = useState<RecipientDriver[]>([]);

  /** The confirmation the owner asked for: who receives, and who is skipped. */
  const [sendPlan, setSendPlan] = useState<{
    plan: RecipientPlan;
    period: { kind: 'week'; weekNumber: number } | { kind: 'month' };
  } | null>(null);
  const [sending, setSending] = useState(false);
  const [sendProgress, setSendProgress] = useState<{ done: number; total: number } | null>(null);

  useEffect(() => {
    if (viewMode === 'weekly') {
      loadWeeklyData();
    } else if (viewMode === 'monthly') {
      loadMonthlyData();
    }
  }, [selectedYear, selectedMonth, viewMode]);

  // No company filter, as for the drivers below: the policy answers it.
  const fetchHandovers = async (): Promise<HandoverRecord[]> => {
    const { data, error } = await supabase
      .from('abrechnung_handovers')
      .select('year, month, week_number, driver_name, amount')
      .eq('year', selectedYear)
      .eq('month', selectedMonth);
    if (error) throw error;
    return (data ?? []) as HandoverRecord[];
  };

  const loadWeeklyData = async () => {
    try {
      setLoading(true);
      setLoadFailed(false);
      const { data, error } = await supabase.rpc('get_weekly_abrechnung', {
        p_year: selectedYear,
        p_month: selectedMonth
      });

      if (error) throw error;
      // Read with the rows, and a failure fails the load: a status computed from
      // hand-overs that did not arrive would read "still with the driver" for
      // everybody, which is a claim.
      setHandovers(await fetchHandovers());
      setWeeklyData(data || []);

      const uniqueDrivers = Array.from(new Set(data?.map((d: WeeklyAbrechnung) => d.driver_name) || []));
      setDrivers(uniqueDrivers as string[]);

      const uniqueWeeks = Array.from(new Set(data?.map((d: WeeklyAbrechnung) => d.week_number) || []));
      setAvailableWeeks((uniqueWeeks as number[]).sort((a, b) => a - b));
    } catch (error: any) {
      showToast('error', t('abr.loadFailed'), error.message);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  };

  const loadMonthlyData = async () => {
    try {
      setLoading(true);
      setLoadFailed(false);
      // The weekly rows of the month are cleared first and read again below: the
      // monthly handover is split over them, so it must never be computed over
      // the rows of a month that was on screen before.
      setWeeklyData([]);
      const { data, error } = await supabase.rpc('get_monthly_abrechnung', {
        p_year: selectedYear,
        p_month: selectedMonth
      });

      if (error) throw error;
      // The same call the weekly view makes, so the per-week amounts the split
      // uses are the numbers the weekly view shows. A failure fails the load.
      const { data: weeks, error: weeksError } = await supabase.rpc('get_weekly_abrechnung', {
        p_year: selectedYear,
        p_month: selectedMonth
      });
      if (weeksError) throw weeksError;
      setHandovers(await fetchHandovers());
      setMonthlyData(data || []);
      setWeeklyData(weeks || []);

      const uniqueDrivers = Array.from(new Set(data?.map((d: MonthlyAbrechnung) => d.driver_name) || []));
      setDrivers(uniqueDrivers as string[]);
    } catch (error: any) {
      showToast('error', t('abr.loadFailed'), error.message);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  };

  /**
   * Tankenquote's two reads.
   *
   * The rule being preserved: Tankenquote counts only receipts whose Kategorie
   * is `Tanken` for that driver and period, over Netto-Fahrpreis plus
   * Aktionen, and only the percentage is shown. Neither term changes here.
   *
   * What changes is that a failed read no longer answers zero. `data` is null
   * on an error, so `?? []` turned a refusal into "this driver bought no
   * fuel": with the receipts read failed and the income read fine, the quote
   * computed as 0 / umsatz and the card printed **Tankenquote 0,00 %** — on
   * the card html2canvas renders and the driver is sent. CLAUDE.md: a figure
   * whose load failed is not shown.
   *
   * Throwing puts it on the failure path the two callers already have: their
   * catch shows `abr.detailsFailed` and never sets `detailModalData`, so no
   * card is drawn and no image can be exported from it. Deliberately *not*
   * `loadFailed` — that flag blanks the whole Abrechnung table, whose own RPC
   * read succeeded, and its retry button re-runs that RPC and not this.
   */
  const fetchTankenAndUmsatz = async (
    driverName: string,
    startIso: string,
    endIso: string,
  ): Promise<{ tankenBrutto: number; umsatzNetto: number }> => {
    const [receiptsRes, incomeRes] = await Promise.all([
      supabase
        .from('receipts')
        .select('expense, description')
        .eq('driver_name', driverName)
        .gte('business_date', startIso)
        .lte('business_date', endIso),
      supabase
        .from('income')
        .select('amount, type')
        .eq('driver_name', driverName)
        .gte('date', startIso)
        .lte('date', endIso)
        .in('type', ['umsatz', 'aktionen']),
    ]);

    if (receiptsRes.error) throw receiptsRes.error;
    if (incomeRes.error) throw incomeRes.error;

    const tankenBrutto = (receiptsRes.data ?? [])
      .filter(r => /^tanken$/i.test((r.description ?? '').trim()))
      .reduce((sum: number, r: { expense: number }) => sum + Number(r.expense), 0);

    // Umsatz basis = Netto-Fahrpreis (type=umsatz) + Aktionen (type=aktionen) only
    const umsatzNetto = (incomeRes.data ?? [])
      .reduce((sum: number, r: { amount: number }) => sum + Number(r.amount), 0);

    return { tankenBrutto, umsatzNetto };
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: 'EUR'
    }).format(amount);
  };

  const formatPercent = (value: number) =>
    value.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' %';

  const calcTankenquote = (tankenBrutto: number, umsatzNetto: number): number | null => {
    if (!umsatzNetto || umsatzNetto <= 0) return null;
    return (tankenBrutto / umsatzNetto) * 100;
  };

  // Tankenquote card — rendered in both visible modal and off-screen share card
  const renderTankenquoteCard = (data: DetailedAbrechnungData) => {
    const quote = calcTankenquote(data.tankenBrutto, data.umsatzNetto);
    return (
      <div style={{
        background: isDark ? 'rgba(234,88,12,0.07)' : '#fff9f5',
        border: isDark ? '1px solid rgba(234,88,12,0.25)' : '1px solid #fed7aa',
        borderRadius: 12, padding: '14px 16px',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: isDark ? '#fb923c' : '#c2410c' }}>
          {t('abr.tankenquote')}
        </span>
        <span style={{ fontSize: 18, fontWeight: 900, color: isDark ? '#fb923c' : '#c2410c', letterSpacing: '-0.01em' }}>
          {quote !== null ? formatPercent(quote) : '—'}
        </span>
      </div>
    );
  };

  const getWeekLabel = (weekNumber: number) => {
    return t('common.weekNumber', { number: weekNumber });
  };

  // Loaded once per company. A failure leaves the list empty, which makes the
  // mail buttons report "no recipients" rather than silently sending to nobody.
  //
  // No company filter, deliberately: this screen names no company anywhere and
  // every query on it is scoped by RLS, which answers `get_active_company_id()` —
  // the opened company inside a support session and the member's own otherwise.
  // Adding a filter here would introduce a second source for a question the
  // policy already answers, and the two could disagree.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { data, error } = await supabase
        .from('drivers')
        .select('id, name, email')
        .order('name');
      if (cancelled) return;
      if (error) {
        console.error('Abrechnung: loading drivers for the mail buttons failed', error);
        setDriverRecords([]);
        return;
      }
      setDriverRecords((data ?? []) as RecipientDriver[]);
    })();
    return () => { cancelled = true; };
  }, []);

  /**
   * The detail a driver's card and mail are built from, for one table row.
   *
   * Extracted from `handleRowClick` unchanged so the bulk send builds exactly what
   * the dialog shows. A second way to compute these figures is how a mail and the
   * image attached to it would come to disagree.
   */
  const buildDetail = async (item: WeeklyAbrechnung): Promise<DetailedAbrechnungData | null> => {
    const weeks = getBusinessWeeksForMonth(selectedMonth - 1, selectedYear);
    const weekInfo = weeks.find(w => w.weekNumber === item.week_number);
    if (!weekInfo) return null;

    const startIso = format(weekInfo.firstDay, 'yyyy-MM-dd');
    const endIso = format(weekInfo.lastDay, 'yyyy-MM-dd');
    const { tankenBrutto, umsatzNetto } = await fetchTankenAndUmsatz(item.driver_name, startIso, endIso);

    return {
      driverName: item.driver_name,
      weekNumber: item.week_number,
      weekStartDate: format(weekInfo.firstDay, 'dd.MM.yyyy'),
      weekEndDate: format(weekInfo.lastDay, 'dd.MM.yyyy'),
      totalCash: Number(item.bargeld),
      anzahlBelege: item.anzahl_belege,
      sumBelege: Number(item.ausgegebene_bargeld),
      difference: Number(item.bar_zuruck),
      tankenBrutto,
      umsatzNetto,
    };
  };

  const handleRowClick = async (item: WeeklyAbrechnung) => {
    try {
      const weeks = getBusinessWeeksForMonth(selectedMonth - 1, selectedYear);
      const weekInfo = weeks.find(w => w.weekNumber === item.week_number);

      if (!weekInfo) {
        showToast('error', t('abr.weekNotFound'));
        return;
      }

      const startIso = format(weekInfo.firstDay, 'yyyy-MM-dd');
      const endIso = format(weekInfo.lastDay, 'yyyy-MM-dd');
      const { tankenBrutto, umsatzNetto } = await fetchTankenAndUmsatz(item.driver_name, startIso, endIso);

      const detailData: DetailedAbrechnungData = {
        driverName: item.driver_name,
        weekNumber: item.week_number,
        weekStartDate: format(weekInfo.firstDay, 'dd.MM.yyyy'),
        weekEndDate: format(weekInfo.lastDay, 'dd.MM.yyyy'),
        totalCash: Number(item.bargeld),
        anzahlBelege: item.anzahl_belege,
        sumBelege: Number(item.ausgegebene_bargeld),
        difference: Number(item.bar_zuruck),
        tankenBrutto,
        umsatzNetto,
      };

      setDetailModalData(detailData);
    } catch (error: any) {
      // Nothing half-loaded stays on screen. Not a proven-reachable path — the
      // open modal covers the rows — but the invariant is cheaper to hold
      // unconditionally than to re-derive from the overlay's geometry.
      setDetailModalData(null);
      showToast('error', t('abr.detailsFailed'), error.message);
    }
  };

  /**
   * The month's detail for one monthly row. Extracted from `handleMonthlyRowClick`
   * unchanged, so the month mail builds exactly what the modal shows.
   */
  const buildMonthDetail = async (item: MonthlyAbrechnung): Promise<DetailedAbrechnungData> => {
    const { start, end } = getBusinessMonthRange(selectedMonth - 1, selectedYear);

    const startIso = format(start, 'yyyy-MM-dd');
    const endIso = format(end, 'yyyy-MM-dd');
    const { tankenBrutto, umsatzNetto } = await fetchTankenAndUmsatz(item.driver_name, startIso, endIso);

    const detailData: DetailedAbrechnungData = {
      driverName: item.driver_name,
      weekNumber: 0,
      weekStartDate: format(start, 'dd.MM.yyyy'),
      weekEndDate: format(end, 'dd.MM.yyyy'),
      totalCash: Number(item.bargeld),
      anzahlBelege: item.anzahl_belege,
      sumBelege: Number(item.ausgegebene_bargeld),
      difference: Number(item.bar_zuruck),
      tankenBrutto,
      umsatzNetto,
    };

    return detailData;
  };

  const handleMonthlyRowClick = async (item: MonthlyAbrechnung) => {
    try {
      const detailData = await buildMonthDetail(item);

      setDetailModalData(detailData);
    } catch (error: any) {
      // Nothing half-loaded stays on screen. Not a proven-reachable path — the
      // open modal covers the rows — but the invariant is cheaper to hold
      // unconditionally than to re-derive from the overlay's geometry.
      setDetailModalData(null);
      showToast('error', t('abr.detailsFailed'), error.message);
    }
  };

  const getFilteredData = () => {
    let filtered = [...weeklyData];

    if (selectedDriver !== 'all') {
      filtered = filtered.filter(item => item.driver_name === selectedDriver);
    }

    if (selectedWeek !== 'all') {
      filtered = filtered.filter(item => item.week_number === selectedWeek);
    }

    return filtered;
  };

  const groupByWeek = () => {
    const filtered = getFilteredData();
    const grouped: { [key: number]: WeeklyAbrechnung[] } = {};
    filtered.forEach(item => {
      if (!grouped[item.week_number]) {
        grouped[item.week_number] = [];
      }
      grouped[item.week_number].push(item);
    });
    return grouped;
  };

  const calculateWeekTotals = (weekData: WeeklyAbrechnung[]) => {
    return weekData.reduce((acc, item) => ({
      anzahl_belege: acc.anzahl_belege + item.anzahl_belege,
      ausgegebene_bargeld: acc.ausgegebene_bargeld + Number(item.ausgegebene_bargeld),
      bargeld: acc.bargeld + Number(item.bargeld),
      bar_zuruck: acc.bar_zuruck + Number(item.bar_zuruck)
    }), { anzahl_belege: 0, ausgegebene_bargeld: 0, bargeld: 0, bar_zuruck: 0 });
  };

  // Reusable function to generate settlement image blob
  const generateSettlementImageBlob = async (): Promise<{ blob: Blob; fileName: string } | null> => {
    if (!detailModalData) {
      showToast('error', t('common.error'), t('abr.noData'));
      return null;
    }

    if (!shareableCardRef.current) {
      showToast('error', t('common.error'), t('abr.noContentArea'));
      return null;
    }

    try {
      // Wait for fonts and images to load
      await document.fonts.ready;
      await new Promise(resolve => setTimeout(resolve, 300));

      const element = shareableCardRef.current;

      // Defensive check before accessing properties
      if (!element) {
        showToast('error', t('common.error'), t('abr.elementUnavailable'));
        return null;
      }

      const canvas = await html2canvas(element, {
        backgroundColor: isDark ? '#0d1117' : '#ffffff',
        scale: 3,
        useCORS: true,
        logging: false,
        windowWidth: element.scrollWidth || element.offsetWidth,
        windowHeight: element.scrollHeight || element.offsetHeight,
      });

      // Convert canvas to blob
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('Failed to create blob'));
          }
        }, 'image/png', 1.0);
      });

      // Generate clean filename
      const driverNameClean = detailModalData.driverName.toLowerCase().replace(/\s+/g, '-');
      const periodLabel = detailModalData.weekNumber === 0
        ? `${MONTH_NAMES[selectedMonth - 1].toLowerCase()}-${selectedYear}`
        : `woche-${detailModalData.weekNumber}`;
      const fileName = `abrechnung-${driverNameClean}-${periodLabel}.png`;

      return { blob, fileName };
    } catch (error: any) {
      showToast('error', t('abr.imageFailed'), error.message || t('overview.error.unknown'));
      console.error('Image generation error:', error);
      return null;
    }
  };

  // Copy image to clipboard
  const handleCopyImage = async () => {
    if (!detailModalData || isSharing) return;

    try {
      setIsSharing(true);
      showToast('info', t('abr.creatingImage'));

      const imageData = await generateSettlementImageBlob();
      if (!imageData) return;

      const { blob } = imageData;

      // Check if Clipboard API is supported
      if (!navigator.clipboard || !navigator.clipboard.write) {
        showToast('error', t('abr.notSupported'), t('abr.copyNotSupported'));
        return;
      }

      // Try to copy image to clipboard
      try {
        const clipboardItem = new ClipboardItem({
          'image/png': blob
        });

        await navigator.clipboard.write([clipboardItem]);
        showToast('success', t('abr.copiedToClipboard'));
      } catch (clipError: any) {
        console.error('Clipboard error:', clipError);
        showToast('error', t('abr.copyFailed'), t('abr.copyNotSupported'));
      }
    } catch (error: any) {
      showToast('error', t('abr.copyFailed'), error.message || t('overview.error.unknown'));
      console.error('Copy error:', error);
    } finally {
      setIsSharing(false);
    }
  };

  /**
   * The figures a mail carries, from the detail the card was drawn from.
   *
   * One reading for both, so the numbers in the mail and the numbers in the
   * attached image cannot differ. That is the whole reason the browser sends them
   * rather than the function computing its own.
   */
  const figuresOf = (detail: DetailedAbrechnungData) => ({
    cash: detail.totalCash,
    belege: detail.sumBelege,
    difference: detail.difference,
    belegeCount: detail.anzahlBelege,
    // The screen shows the quota only when there is revenue to divide by, and the
    // mail leaves the line out entirely rather than printing a nought that reads
    // as "they fuelled nothing".
    tankenquote: detail.umsatzNetto > 0
      ? (detail.tankenBrutto / detail.umsatzNetto) * 100
      : null,
  });

  const periodOf = (detail: DetailedAbrechnungData) => ({
    label: detail.weekNumber === 0
      ? `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`
      : `${getWeekLabel(detail.weekNumber)} - ${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`,
    range: `${detail.weekStartDate} – ${detail.weekEndDate}`,
  });

  /**
   * Mails the Abrechnung on screen to the driver it is about.
   *
   * The address is not passed: the function reads it from the database, scoped to
   * this company. All this sends is which driver, which period, the figures and
   * the image.
   */
  const handleSendToDriver = async () => {
    if (!detailModalData || isSharing) return;
    const plan = planRecipients([detailModalData.driverName], driverRecords);

    if (plan.ambiguous.length > 0) {
      showToast('error', t('abr.mail.ambiguousTitle'), t('abr.mail.ambiguous', { name: detailModalData.driverName }));
      return;
    }
    if (plan.unknown.length > 0) {
      showToast('error', t('abr.mail.unknownTitle'), t('abr.mail.unknown', { name: detailModalData.driverName }));
      return;
    }
    if (plan.noEmail.length > 0) {
      showToast('warning', t('abr.mail.noEmailTitle'), t('abr.mail.noEmailOne', { name: detailModalData.driverName }));
      return;
    }

    const recipient = plan.sendable[0];
    try {
      setIsSharing(true);
      // No image (owner, 04.10.2026): *"no need to create the photo and send it
      // to the driver in the email, it is enough to send the data as text"*. The
      // figures are in the mail's own body, so the card added a rendering step, a
      // 450 ms wait per driver and a megabyte of attachment for nothing.
      const period = periodOf(detailModalData);

      const result = await sendAbrechnungMail({
        driverId: recipient.driverId,
        periodLabel: period.label,
        periodRange: period.range,
        figures: figuresOf(detailModalData),
        imageBase64: '',
      });

      if (result.ok) {
        showToast('success', t('abr.mail.sentTitle'), t('abr.mail.sentOne', { email: recipient.email }));
      } else {
        showToast('error', t('abr.mail.failedTitle'), t('abr.mail.failedOne', { name: recipient.driverName }));
      }
    } catch (error) {
      showToast('error', t('abr.mail.failedTitle'), (error as Error).message);
    } finally {
      setIsSharing(false);
    }
  };

  /** Opens the confirmation for a week. Nothing is sent until it is accepted. */
  const openWeekSend = (weekData: WeeklyAbrechnung[], weekNumber: number) => {
    const plan = planRecipients(weekData.map(row => row.driver_name), driverRecords);
    setSendPlan({ plan, period: { kind: 'week', weekNumber } });
  };

  /** Opens the confirmation for the month, over the monthly rows on screen. */
  const openMonthSend = (monthRows: MonthlyAbrechnung[]) => {
    const plan = planRecipients(monthRows.map(row => row.driver_name), driverRecords);
    setSendPlan({ plan, period: { kind: 'month' } });
  };

  /**
   * Sends one week to every driver the plan found an address for.
   *
   * One request per driver, so one answer per driver. The image is rebuilt for
   * each: the off-screen card renders from `detailModalData`, so the loop sets it,
   * waits for the DOM to catch up — the same wait the single send already makes —
   * and screenshots. Slower than sending figures alone, and it is what the owner
   * asked for: the numbers and the picture.
   */
  const confirmWeekSend = async () => {
    if (!sendPlan || sending || sendPlan.period.kind !== 'week') return;
    const { plan } = sendPlan;
    const rows = groupByWeek()[sendPlan.period.weekNumber] ?? [];

    setSending(true);
    setSendProgress({ done: 0, total: plan.sendable.length });
    let sent = 0;
    const failed: string[] = [];

    try {
      for (const [index, recipient] of plan.sendable.entries()) {
        const row = rows.find(r => r.driver_name === recipient.rowName);
        if (!row) { failed.push(recipient.driverName); continue; }

        const detail = await buildDetail(row);
        if (!detail) { failed.push(recipient.driverName); continue; }

        // No card is captured any more, so this driver's detail is not rendered
        // off screen and the 450 ms wait that let it paint is gone with it. The
        // whole week therefore sends in a fraction of the time it used to.
        const period = periodOf(detail);

        const result = await sendAbrechnungMail({
          driverId: recipient.driverId,
          periodLabel: period.label,
          periodRange: period.range,
          figures: figuresOf(detail),
          imageBase64: '',
        });

        if (result.ok) sent++;
        else failed.push(recipient.driverName);
        setSendProgress({ done: index + 1, total: plan.sendable.length });
      }
    } finally {
      setDetailModalData(null);
      setSending(false);
      setSendProgress(null);
      setSendPlan(null);
    }

    if (failed.length === 0) {
      showToast('success', t('abr.mail.sentTitle'), t('abr.mail.sentMany', { count: sent }));
    } else {
      showToast('warning', t('abr.mail.partialTitle'),
        t('abr.mail.partial', { sent, failed: failed.length, names: failed.join(', ') }));
    }
  };


  /**
   * Sends the month to every driver the plan found an address for. The figures are
   * `buildMonthDetail`'s, the ones the monthly detail modal shows. One request per
   * driver, sequential, no image, and no `abrechnung_deliveries` row: that table
   * belongs to the schedule job.
   */
  const confirmMonthSend = async () => {
    if (!sendPlan || sending || sendPlan.period.kind !== 'month') return;
    const { plan } = sendPlan;
    const rows = getFilteredMonthlyData();

    setSending(true);
    setSendProgress({ done: 0, total: plan.sendable.length });
    let sent = 0;
    const failed: string[] = [];

    try {
      for (const [index, recipient] of plan.sendable.entries()) {
        const row = rows.find(r => r.driver_name === recipient.rowName);
        if (!row) { failed.push(recipient.driverName); continue; }

        let detail: DetailedAbrechnungData;
        try {
          detail = await buildMonthDetail(row);
        } catch {
          failed.push(recipient.driverName);
          continue;
        }

        const period = periodOf(detail);
        const result = await sendAbrechnungMail({
          driverId: recipient.driverId,
          periodLabel: period.label,
          periodRange: period.range,
          figures: figuresOf(detail),
          imageBase64: '',
        });

        if (result.ok) sent++;
        else failed.push(recipient.driverName);
        setSendProgress({ done: index + 1, total: plan.sendable.length });
      }
    } finally {
      setDetailModalData(null);
      setSending(false);
      setSendProgress(null);
      setSendPlan(null);
    }

    if (failed.length === 0) {
      showToast('success', t('abr.mail.sentTitle'), t('abr.mail.sentMany', { count: sent }));
    } else {
      showToast('warning', t('abr.mail.partialTitle'),
        t('abr.mail.partial', { sent, failed: failed.length, names: failed.join(', ') }));
    }
  };

  // Download image locally
  const handleDownloadImage = async () => {
    if (!detailModalData || isSharing) return;

    try {
      setIsSharing(true);
      showToast('info', t('abr.creatingImage'));

      const imageData = await generateSettlementImageBlob();
      if (!imageData) return;

      const { blob, fileName } = imageData;

      // Download the image
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      showToast('success', t('abr.downloaded'));
    } catch (error: any) {
      showToast('error', t('abr.downloadFailed'), error.message || t('overview.error.unknown'));
      console.error('Download error:', error);
    } finally {
      setIsSharing(false);
    }
  };

  const openHandover = (item: WeeklyAbrechnung, state: HandoverState) => {
    setHandoverError(null);
    setHandoverText(formatCentsForInput(state.recorded ? state.givenCents : defaultHandoverCents(state.dueCents)));
    setHandoverTarget({
      key: { year: item.year, month: item.month, week_number: item.week_number, driver_name: item.driver_name },
      state,
    });
  };

  /** Opens the monthly handover: one amount, split over the driver's weeks on save. */
  const openMonthHandover = (item: MonthlyAbrechnung, state: HandoverState) => {
    const weekIndex = indexWeeklyHandovers(handovers);
    const weeks = weeklyData
      .filter(row => row.driver_name === item.driver_name)
      .map(row => ({
        week_number: row.week_number,
        dueCents: toCents(Number(row.bar_zuruck)),
        givenCents: weeklyGivenCents(weekIndex, row),
      }))
      .sort((a, b) => a.week_number - b.week_number);
    setHandoverError(null);
    setHandoverText(formatCentsForInput(state.recorded ? state.givenCents : defaultHandoverCents(state.dueCents)));
    setHandoverMonth({ driverName: item.driver_name, state, weeks });
  };

  /**
   * The monthly handover as ONE bulk upsert: a row for every week of the driver,
   * so the month's recorded sum is exactly what was typed and the write is atomic.
   */
  const saveMonthHandover = async () => {
    if (!handoverMonth || !effectiveCompanyId || handoverSaving) return;
    const cents = parseGermanAmountToCents(handoverText);
    if (cents === null) {
      setHandoverError(t('abr.handover.invalidAmount'));
      return;
    }
    const split = allocateMonthlyHandover(handoverMonth.weeks, cents);
    if (split.length === 0) {
      setHandoverError(t('abr.handover.saveFailed'));
      return;
    }
    setHandoverSaving(true);
    setHandoverError(null);
    try {
      const { error } = await supabase.from('abrechnung_handovers').upsert(
        split.map(week => ({
          company_id: effectiveCompanyId,
          year: selectedYear,
          month: selectedMonth,
          week_number: week.week_number,
          driver_name: handoverMonth.driverName,
          amount: formatCentsForNumeric(week.amountCents),
        })),
        { onConflict: 'company_id,year,month,week_number,driver_name' },
      );
      if (error) throw error;
      showToast('success', t('abr.handover.saved'));
      setHandoverMonth(null);
      try {
        setHandovers(await fetchHandovers());
      } catch (reloadError) {
        setLoadFailed(true);
        showToast('error', t('abr.loadFailed'), (reloadError as { message?: string }).message);
      }
    } catch (error) {
      setHandoverError((error as { message?: string }).message || t('abr.handover.saveFailed'));
    } finally {
      setHandoverSaving(false);
    }
  };

  const saveHandover = async () => {
    if (handoverMonth) { await saveMonthHandover(); return; }
    if (!handoverTarget || !effectiveCompanyId || handoverSaving) return;
    const cents = parseGermanAmountToCents(handoverText);
    if (cents === null) {
      setHandoverError(t('abr.handover.invalidAmount'));
      return;
    }
    setHandoverSaving(true);
    setHandoverError(null);
    try {
      // 0 is written as 0: "he handed nothing over" is an answer, and no row at
      // all is "nobody confirmed anything".
      const { error } = await supabase.from('abrechnung_handovers').upsert(
        {
          company_id: effectiveCompanyId,
          ...handoverTarget.key,
          amount: formatCentsForNumeric(cents),
        },
        { onConflict: 'company_id,year,month,week_number,driver_name' },
      );
      if (error) throw error;
      showToast('success', t('abr.handover.saved'));
      setHandoverTarget(null);
      // A list that cannot be re-read is not shown as if it were current.
      try {
        setHandovers(await fetchHandovers());
      } catch (reloadError: any) {
        setLoadFailed(true);
        showToast('error', t('abr.loadFailed'), reloadError.message);
      }
    } catch (error: any) {
      setHandoverError(error.message || t('abr.handover.saveFailed'));
    } finally {
      setHandoverSaving(false);
    }
  };

  const getFilteredMonthlyData = () => {
    let filtered = [...monthlyData];

    if (selectedDriver !== 'all') {
      filtered = filtered.filter(item => item.driver_name === selectedDriver);
    }

    return filtered;
  };

  const calculateMonthlyTotals = (data: MonthlyAbrechnung[]) => {
    return data.reduce((acc, item) => ({
      anzahl_belege: acc.anzahl_belege + item.anzahl_belege,
      ausgegebene_bargeld: acc.ausgegebene_bargeld + Number(item.ausgegebene_bargeld),
      bargeld: acc.bargeld + Number(item.bargeld),
      bar_zuruck: acc.bar_zuruck + Number(item.bar_zuruck)
    }), { anzahl_belege: 0, ausgegebene_bargeld: 0, bargeld: 0, bar_zuruck: 0 });
  };

  /**
   * The Abrechnung as a workbook — the screen's first output that is not a
   * picture. Until now its only export was an html2canvas PNG of one driver's
   * card, reachable from the row-detail dialog alone, so a month of some thirty
   * amounts was retyped into the Steuerberater's figures by hand.
   *
   * **The rule being preserved: the weekly balance is cash collected minus cash
   * expenses, and positive means the driver owes the company.** `bar_zuruck`
   * reaches the file with its sign unchanged — the same number `barZurueck()`
   * prints below, which colours a negative red and does not flip it.
   *
   * Nothing is recomputed. The rows are `getFilteredData()` /
   * `getFilteredMonthlyData()`, and the totals are this screen's own
   * `calculateWeekTotals` / `calculateMonthlyTotals` over exactly that set, so
   * the file and the table cannot disagree. The screen prints one totals row per
   * week and the workbook has one, so the file's is the sum over the whole
   * filtered set.
   *
   * The off-screen html2canvas card and `generateSettlementImageBlob` are
   * untouched: a picture's look is its content, and this adds a second output
   * beside it. The filter band names the period, the view, the driver and the
   * week, because a saved file is read without these controls beside it.
   */
  const handleExport = () => {
    const weekly = viewMode === 'weekly';
    const rows = weekly ? getFilteredData() : getFilteredMonthlyData();
    const totals = weekly ? calculateWeekTotals(getFilteredData()) : calculateMonthlyTotals(getFilteredMonthlyData());
    const filterLine = (label: string, value: string) => t('ui.export.filterLine', { label, value });
    const filterSummary = [
      // MONTH_NAMES, not a dictionary key: the headings above the tables print
      // the same array, so the file names the period exactly as the screen does.
      filterLine(t('common.period'), `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`),
      filterLine(t('abr.viewMode'), weekly ? t('abr.weekly') : t('abr.monthly')),
      filterLine(t('common.driver'), selectedDriver === 'all' ? t('common.allDrivers') : selectedDriver),
    ];
    if (weekly) {
      filterSummary.push(filterLine(t('common.week'), selectedWeek === 'all' ? t('abr.allWeeks') : getWeekLabel(selectedWeek)));
    }

    try {
      exportPicker.table('abrechnung', buildAbrechnungExport({
        mode: viewMode,
        rows,
        totals,
        year: selectedYear,
        month: selectedMonth,
        filterSummary,
        labels: {
          sheetTitle: t('nav.abrechnung'),
          week: t('common.week'),
          weeks: t('common.weeks'),
          driver: t('common.driver'),
          belege: t('abr.belegCount'),
          spent: t('abr.col.spentCash'),
          cash: t('abr.col.cash'),
          barZurueck: t('abr.col.barZurueck'),
          chrome: exportChrome,
        },
      }));
    } catch (error: any) {
      // A throw in an onClick with no error boundary produces no file and no
      // message, which is the silent refusal #154 had to fix elsewhere.
      showToast('error', t('ui.export.failed'), error?.message);
    }
  };

  // ── Presentation (phase 5) ────────────────────────────────────────────────
  // Everything above is the screen's logic and is unchanged, but for the five
  // `loadFailed` lines and `handleExport`, which only reads what is already
  // there; everything below only draws it. The tables show the
  // RPC's rows and the sums calculateWeekTotals and calculateMonthlyTotals
  // return, formatted through utils/money.ts (formatEuro): this block adds no
  // arithmetic. Bar zurück is the RPC's bar_zuruck, cash collected minus cash
  // spent; positive means the driver owes the company.
  //
  // What stays as it was: the off-screen card below, which html2canvas turns
  // into the image a driver is sent. Its look is that picture, so it keeps its
  // own colours and renderTankenquoteCard above.

  // formatEuro refuses a value that is not a finite amount. A figure shows such
  // a value as it is rather than taking the screen down, as DataTable does.
  const euro = (amount: number) => (Number.isFinite(amount) ? formatEuro(amount) : String(amount));

  const barZurueck = (amount: number) => (
    <span className={cn('inline-flex items-center justify-end gap-1 font-semibold', amount >= 0 ? 'text-positive' : 'text-critical')}>
      {/* Below `sm` the row carries two 40 px actions and a status under the name, so
          the arrow goes: the sign and the colour still say which way it points. */}
      {amount >= 0 ? <TrendingUp aria-hidden className="hidden size-4 sm:block" /> : <TrendingDown aria-hidden className="hidden size-4 sm:block" />}
      {euro(amount)}
    </span>
  );

  /**
   * One row's hand-over state. The weekly table looks its record up by the
   * Abrechnung's own identity; the monthly one sums the driver's weekly records
   * and derives against the monthly Difference, exactly as the weekly one does.
   */
  const weeklyIndex = indexWeeklyHandovers(handovers);
  const handoverStateOf = (row: WeeklyAbrechnung | MonthlyAbrechnung): HandoverState => {
    const due = toCents(Number(row.bar_zuruck));
    const given = 'week_count' in row
      ? monthlyGivenCents(handovers, row.year, row.month, row.driver_name)
      : weeklyGivenCents(weeklyIndex, row);
    return deriveHandover(due, given);
  };

  const statusBadge = (state: HandoverState) => {
    switch (state.status) {
      case 'given':
        return (
          <span className="inline-flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5">
            <Badge tone="positive" className="px-1.5 sm:px-2"><CheckCircle2 aria-hidden />{t('abr.handover.status.given')}</Badge>
            {state.excessCents > 0 ? (
              <span className="text-xs text-fg-muted">{t('abr.handover.excess', { amount: euro(state.excessCents / 100) })}</span>
            ) : null}
          </span>
        );
      case 'partial':
        return (
          <span className="inline-flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5">
            <Badge tone="caution" className="px-1.5 sm:px-2"><CircleDashed aria-hidden />{t('abr.handover.status.partial')}</Badge>
            <span className="text-xs text-fg-muted">{t('abr.handover.remaining', { amount: euro(state.remainingCents / 100) })}</span>
          </span>
        );
      case 'open':
        return (
          <Badge tone="critical" className="px-1.5 sm:px-2"><AlertCircle aria-hidden />{t('abr.handover.status.open')}</Badge>
        );
      default:
        return <Badge tone="neutral" className="px-1.5 sm:px-2"><Minus aria-hidden />{t('abr.handover.status.noneDue')}</Badge>;
    }
  };

  // How many rows the export would write, so the button is offered for neither an
  // empty month nor a filter that matches nothing.
  const exportableRows = viewMode === 'weekly' ? getFilteredData().length : getFilteredMonthlyData().length;

  type AbrechnungTotals = { anzahl_belege: number; ausgegebene_bargeld: number; bargeld: number; bar_zuruck: number };

  function abrechnungColumns<Row extends WeeklyAbrechnung | MonthlyAbrechnung>(): DataTableColumn<Row>[] {
    return [
      {
        id: 'driver',
        header: t('common.driver'),
        value: item => item.driver_name,
        sortable: true,
        className: 'ps-3 pe-1 sm:px-4',
        cell: row => {
          // Widened to the union, where `in` narrows; a type parameter does not.
          const item: WeeklyAbrechnung | MonthlyAbrechnung = row;
          // Below `sm` the Status column is hidden, so the status moves under the
          // name: the table has room for the name, the Difference and two actions.
          const phoneStatus = <span className="mt-1 block sm:hidden">{statusBadge(handoverStateOf(item))}</span>;
          return 'week_count' in item ? (
            <span className="font-medium">
              {item.driver_name}
              <span className="ms-2 whitespace-nowrap text-xs font-normal text-fg-subtle">
                ({item.week_count} {item.week_count === 1 ? t('common.week') : t('common.weeks')})
              </span>
              {phoneStatus}
            </span>
          ) : (
            <span className="font-medium">
              {item.driver_name}
              {phoneStatus}
            </span>
          );
        },
      },
      { id: 'belege', header: t('abr.belegCount'), kind: 'number', value: item => item.anzahl_belege, hideBelow: 'md' },
      { id: 'spent', header: t('abr.col.spentCash'), kind: 'currency', value: item => Number(item.ausgegebene_bargeld), hideBelow: 'sm' },
      { id: 'cash', header: t('abr.col.cash'), kind: 'currency', value: item => Number(item.bargeld), hideBelow: 'sm' },
      {
        id: 'barZurueck',
        header: t('abr.col.barZurueck'),
        kind: 'currency',
        className: 'ps-1 pe-1 sm:px-4',
        value: item => Number(item.bar_zuruck),
        sortable: true,
        cell: item => barZurueck(Number(item.bar_zuruck)),
      },
      {
        id: 'handoverGiven',
        header: t('abr.handover.col.given'),
        kind: 'currency',
        hideBelow: 'sm',
        value: item => handoverStateOf(item).givenCents / 100,
        // The dash is no record; 0,00 is a record of nothing handed over.
        cell: item => {
          const state = handoverStateOf(item);
          return state.recorded ? euro(state.givenCents / 100) : <span className="text-fg-subtle">—</span>;
        },
      },
      {
        id: 'handoverStatus',
        header: t('abr.handover.col.status'),
        hideBelow: 'sm',
        className: 'ps-2 pe-3 sm:px-4',
        value: item => handoverStateOf(item).status,
        cell: item => statusBadge(handoverStateOf(item)),
      },
    ];
  }

  const totalsRow = (totals: AbrechnungTotals, rows: (WeeklyAbrechnung | MonthlyAbrechnung)[]) => ({
    driver: t('overview.common.gesamt'),
    belege: formatNumber(totals.anzahl_belege),
    spent: euro(totals.ausgegebene_bargeld),
    cash: euro(totals.bargeld),
    barZurueck: barZurueck(totals.bar_zuruck),
    handoverGiven: euro(sumGivenCents(rows.map(handoverStateOf)) / 100),
  });

  const handoverButton = (item: WeeklyAbrechnung) => {
    const state = handoverStateOf(item);
    // Nothing to hand over and nothing recorded: no action to offer.
    if (!canRecordHandover || (state.status === 'none_due' && !state.recorded)) return null;
    return (
      <Tooltip content={t('abr.handover.action')}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('abr.handover.actionFor', { name: item.driver_name })}
          onClick={() => openHandover(item, state)}
        >
          <HandCoins aria-hidden />
        </Button>
      </Tooltip>
    );
  };

  const monthHandoverButton = (item: MonthlyAbrechnung) => {
    const state = handoverStateOf(item);
    // A figure whose load failed is not shown, and nothing to hand over means no action.
    if (loadFailed || !canRecordHandover || (state.status === 'none_due' && !state.recorded)) return null;
    return (
      <Tooltip content={t('abr.handover.action')}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('abr.handover.actionFor', { name: item.driver_name })}
          onClick={() => openMonthHandover(item, state)}
        >
          <HandCoins aria-hidden />
        </Button>
      </Tooltip>
    );
  };

  const detailsButton = (driverName: string, open: () => void) => (
    <Tooltip content={t('abr.details')}>
      <Button variant="ghost" size="icon-sm" aria-label={t('abr.detailsFor', { name: driverName })} onClick={open}>
        <FileText aria-hidden />
      </Button>
    </Tooltip>
  );

  const noMatches = <EmptyState size="sm" icon={Filter} title={t('abr.noMatches')} />;

  const renderWeeklyTables = () => {
    const groupedData = groupByWeek();
    const weekNumbers = Object.keys(groupedData).map(Number).sort((a, b) => b - a);

    if (weekNumbers.length === 0) return <Card>{noMatches}</Card>;

    return (
      <div className="grid grid-cols-1 gap-6">
        {weekNumbers.map(weekNumber => {
          const weekData = groupedData[weekNumber];
          const totals = calculateWeekTotals(weekData);

          return (
            <section key={weekNumber} aria-labelledby={`abr-week-${weekNumber}`} className="grid grid-cols-1 gap-2">
              <h2 id={`abr-week-${weekNumber}`} className="flex items-center gap-2 text-[15px] font-semibold text-fg">
                <Calendar aria-hidden className="size-4 text-fg-subtle" />
                {getWeekLabel(weekNumber)} - {MONTH_NAMES[selectedMonth - 1]} {selectedYear}
              </h2>
              <DataTable
                caption={t('abr.weekCaption', { period: `${getWeekLabel(weekNumber)}, ${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}` })}
                columns={abrechnungColumns<WeeklyAbrechnung>()}
                rows={weekData}
                getRowId={item => `${item.week_number}-${item.driver_name}`}
                rowActions={item => (
                  <>
                    {handoverButton(item)}
                    {detailsButton(item.driver_name, () => handleRowClick(item))}
                  </>
                )}
                rowActionsLabel={t('abr.details')}
                totals={totalsRow(totals, weekData)}
                totalsActions={
                  // Same shape as the per-row details button directly above it, so
                  // the column reads as one column rather than two controls that
                  // happen to share a cell.
                  <Tooltip content={t('abr.mail.sendWeek')}>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('abr.mail.sendWeek')}
                      onClick={() => openWeekSend(weekData, weekNumber)}
                      disabled={sending || driverRecords.length === 0}
                    >
                      <Mail aria-hidden />
                    </Button>
                  </Tooltip>
                }
              />
            </section>
          );
        })}
      </div>
    );
  };

  const renderMonthlyTable = () => {
    const filteredData = getFilteredMonthlyData();
    const totals = calculateMonthlyTotals(filteredData);

    return (
      <section aria-labelledby="abr-month" className="grid grid-cols-1 gap-2">
        <h2 id="abr-month" className="flex items-center gap-2 text-[15px] font-semibold text-fg">
          <Calendar aria-hidden className="size-4 text-fg-subtle" />
          {MONTH_NAMES[selectedMonth - 1]} {selectedYear}
        </h2>
        <DataTable
          caption={t('abr.monthCaption', { period: `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}` })}
          columns={abrechnungColumns<MonthlyAbrechnung>()}
          rows={filteredData}
          getRowId={item => item.driver_name}
          rowActions={item => (
            <>
              {monthHandoverButton(item)}
              {detailsButton(item.driver_name, () => handleMonthlyRowClick(item))}
            </>
          )}
          rowActionsLabel={t('abr.details')}
          totals={totalsRow(totals, filteredData)}
          totalsActions={
            <Tooltip content={t('abr.mail.sendMonth')}>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('abr.mail.sendMonth')}
                onClick={() => openMonthSend(filteredData)}
                disabled={sending || driverRecords.length === 0}
              >
                <Mail aria-hidden />
              </Button>
            </Tooltip>
          }
          emptyState={noMatches}
        />
        <p className="text-xs text-fg-muted">{t('abr.handover.monthlyNote')}</p>
      </section>
    );
  };

  const noData = (
    <Card>
      <EmptyState icon={FileText} title={t('abr.noDataFor', { period: `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}` })} />
    </Card>
  );

  const content = loading ? (
    <DataTable
      caption={t('abr.weekCaption', { period: `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}` })}
      columns={abrechnungColumns<WeeklyAbrechnung>()}
      rows={[]}
      getRowId={item => `${item.week_number}-${item.driver_name}`}
      loading
    />
  ) : loadFailed ? (
    // A failed load leaves the previous month's rows in state; showing them
    // under the month now selected would be a claim about that month.
    <Alert
      tone="critical"
      title={t('abr.loadFailed')}
      action={
        <Button
          variant="secondary"
          size="sm"
          onClick={() => (viewMode === 'weekly' ? loadWeeklyData() : loadMonthlyData())}
        >
          <RotateCw aria-hidden />
          {t('ui.table.retry')}
        </Button>
      }
    >
      {t('abr.loadFailedBody')}
    </Alert>
  ) : viewMode === 'weekly' ? (
    weeklyData.length === 0 ? noData : renderWeeklyTables()
  ) : monthlyData.length === 0 ? (
    noData
  ) : (
    renderMonthlyTable()
  );

  /** One row of the detail's financial overview, in the tone the old card had. */
  const financeRow = (
    tone: 'positive' | 'critical' | 'brand' | 'caution' | 'neutral',
    icon: LucideIcon,
    label: ReactNode,
    hint: ReactNode,
    amount: ReactNode,
  ) => {
    const Icon = icon;
    const fill = {
      positive: 'border-positive/30 bg-positive-soft',
      critical: 'border-critical/30 bg-critical-soft',
      brand: 'border-brand/30 bg-brand-soft',
      caution: 'border-caution/30 bg-caution-soft',
      neutral: 'border-line bg-sunken',
    }[tone];
    const text = {
      positive: 'text-positive',
      critical: 'text-critical',
      brand: 'text-brand-text',
      caution: 'text-caution',
      neutral: 'text-fg',
    }[tone];
    return (
      <div className={cn('flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-surface border px-4 py-3', fill)}>
        <div className="flex min-w-0 flex-[1_1_11rem] items-center gap-3">
          <Icon aria-hidden className={cn('size-5 shrink-0', text)} />
          <div className="min-w-0">
            <p className={cn('text-sm font-semibold', text)}>{label}</p>
            {hint ? <p className="text-xs text-fg-muted">{hint}</p> : null}
          </div>
        </div>
        <p className={cn('ms-auto shrink-0 text-xl font-semibold tabular-nums', text)}>{amount}</p>
      </div>
    );
  };

  return (
    <div className="font-ui">
      <PageHeader title={t('nav.abrechnung')} description={t('abr.subtitle')} />

      <div className="grid grid-cols-1 gap-6">
        <Card className="flex flex-col gap-4 p-4 lg:flex-row lg:items-end lg:justify-between">
          <Tabs value={viewMode} onValueChange={value => setViewMode(value as ViewMode)}>
            <TabsList variant="segmented" aria-label={t('abr.viewMode')}>
              <TabsTrigger value="weekly">{t('abr.weekly')}</TabsTrigger>
              <TabsTrigger value="monthly">{t('abr.monthly')}</TabsTrigger>
            </TabsList>
          </Tabs>

          <div className="grid grid-cols-2 gap-3 sm:flex sm:flex-wrap sm:items-end">
            {/* After a failed load, the driver and week choices are still the
                previous month's: they would offer that month's people and
                weeks under this month's name. */}
            {!loadFailed && (
              <Field label={t('common.driver')} className="col-span-2 sm:w-52">
                <Select value={selectedDriver} onValueChange={setSelectedDriver}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('common.allDrivers')}</SelectItem>
                    {drivers.map(driver => (
                      <SelectItem key={driver} value={driver}>
                        {driver}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
            {viewMode === 'weekly' && !loadFailed && (
              <Field label={t('common.week')} className="col-span-2 sm:w-40">
                <Select
                  value={String(selectedWeek)}
                  onValueChange={value => setSelectedWeek(value === 'all' ? 'all' : Number(value))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('abr.allWeeks')}</SelectItem>
                    {availableWeeks.map(week => (
                      <SelectItem key={week} value={String(week)}>
                        {getWeekLabel(week)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
            <Field label={t('common.month')} className="sm:w-40">
              <Select value={String(selectedMonth)} onValueChange={value => setSelectedMonth(Number(value))}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MONTH_NAMES.map((month, idx) => (
                    <SelectItem key={idx} value={String(idx + 1)}>
                      {month}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label={t('abr.year')} className="sm:w-28">
              <Select value={String(selectedYear)} onValueChange={value => setSelectedYear(Number(value))}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[2024, 2025, 2026, 2027].map(year => (
                    <SelectItem key={year} value={String(year)}>
                      {year}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {/* Withheld while the read failed or is still running: an empty
                sheet and a total of 0,00 € are claims about the month, and this
                one is reconciled against the Steuerberater's figures. */}
            <Button
              variant="secondary"
              className="col-span-2 sm:col-span-1"
              disabled={loading || loadFailed || exportableRows === 0}
              onClick={handleExport}
            >
              <Download aria-hidden />
              {t('common.exportExcelShort')}
            </Button>
          </div>
        </Card>

        {content}
      </div>

      {/* The off-screen card below is the legacy markup, kept byte for byte:
          html2canvas renders it into the PNG that is shared, copied or
          downloaded, so its look is the document a driver receives. The dialog
          after it is the screen's view of the same figures. */}
      {/* ── The bulk send's confirmation ────────────────────────────────────
          A `Dialog` and not a `ConfirmDialog`, by the rule batch 3 wrote down: it
          stays open while it works and reports its own progress and failures, and
          `ConfirmDialog` closes on confirm.

          It names **every** recipient and **every** driver who will be skipped,
          with the reason. The owner asked for both: the count and the addresses
          before sending, and the drivers without an address named rather than
          passed over in silence. On this product's staging that is not ceremony —
          staging relays real mail to real people, by the owner's own decision, so
          this screen is the last thing between a stray click and a customer's
          drivers. */}
      <Dialog
        open={sendPlan !== null}
        onOpenChange={open => { if (!open && !sending) setSendPlan(null); }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('abr.mail.confirmTitle')}</DialogTitle>
            <DialogDescription>
              {sendPlan && !nothingToSend(sendPlan.plan)
                ? (sendPlan.period.kind === 'month'
                  ? t('abr.mail.confirmLedeMonth', {
                      count: sendPlan.plan.sendable.length,
                      period: `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`,
                    })
                  : t('abr.mail.confirmLede', {
                      count: sendPlan.plan.sendable.length,
                      period: `${getWeekLabel(sendPlan.period.weekNumber)} - ${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`,
                    }))
                : (sendPlan?.period.kind === 'month' ? t('abr.mail.nobodyMonth') : t('abr.mail.nobody'))}
            </DialogDescription>
          </DialogHeader>

          {sendPlan ? (
            <div className="grid grid-cols-1 gap-4 text-sm">
              {sendPlan.plan.sendable.length > 0 ? (
                <div>
                  <p className="mb-1 font-semibold text-fg">{t('abr.mail.confirmRecipients')}</p>
                  <ul className="grid grid-cols-1 gap-1">
                    {sendPlan.plan.sendable.map(recipient => (
                      <li key={recipient.driverId} className="flex flex-wrap justify-between gap-2">
                        <span>{recipient.driverName}</span>
                        {/* The address itself, because a wrong one is the whole
                            risk and nobody can check what they cannot see. */}
                        <span className="text-fg-muted">{recipient.email}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {sendPlan.plan.noEmail.length + sendPlan.plan.ambiguous.length
                + sendPlan.plan.unknown.length > 0 ? (
                <div>
                  <p className="mb-1 font-semibold text-fg">{t('abr.mail.confirmSkipped')}</p>
                  <ul className="grid grid-cols-1 gap-1 text-fg-muted">
                    {sendPlan.plan.noEmail.map(name => (
                      <li key={`n-${name}`} className="flex flex-wrap justify-between gap-2">
                        <span>{name}</span><span>{t('abr.mail.skipNoEmail')}</span>
                      </li>
                    ))}
                    {sendPlan.plan.ambiguous.map(name => (
                      <li key={`a-${name}`} className="flex flex-wrap justify-between gap-2">
                        <span>{name}</span><span>{t('abr.mail.skipAmbiguous')}</span>
                      </li>
                    ))}
                    {sendPlan.plan.unknown.map(name => (
                      <li key={`u-${name}`} className="flex flex-wrap justify-between gap-2">
                        <span>{name}</span><span>{t('abr.mail.skipUnknown')}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          <DialogFooter className="sm:justify-between">
            <DialogClose asChild>
              <Button variant="secondary" disabled={sending}>{t('common.cancel')}</Button>
            </DialogClose>
            <Button
              onClick={() => void (sendPlan?.period.kind === 'month' ? confirmMonthSend() : confirmWeekSend())}
              disabled={sending || !sendPlan || nothingToSend(sendPlan.plan)}
            >
              <Mail aria-hidden />
              {sending && sendProgress
                ? t('abr.mail.sendingProgress', { done: sendProgress.done, total: sendProgress.total })
                : t('abr.mail.confirmSend')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── The hand-over confirmation ───────────────────────────────────────
          A `Dialog`, not a `ConfirmDialog`: it stays open and shows its own
          failure. One amount, which starts at the row's Difference and can be
          changed, because a partial hand-over is the normal case. A record only:
          nothing here moves the Bargeldbestand. */}
      <Dialog
        open={handoverTarget !== null || handoverMonth !== null}
        onOpenChange={open => { if (!open && !handoverSaving) { setHandoverTarget(null); setHandoverMonth(null); } }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('abr.handover.title')}</DialogTitle>
            <DialogDescription>
              {handoverMonth
                ? t('abr.handover.ledeMonth', {
                    name: handoverMonth.driverName,
                    month: MONTH_NAMES[selectedMonth - 1],
                    year: selectedYear,
                  })
                : handoverTarget
                ? t('abr.handover.lede', {
                    name: handoverTarget.key.driver_name,
                    period: `${getWeekLabel(handoverTarget.key.week_number)} - ${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`,
                  })
                : null}
            </DialogDescription>
          </DialogHeader>
          {handoverMonth ? (
            <div className="grid grid-cols-1 gap-4">
              <p className="flex items-center justify-between gap-3 text-sm">
                <span className="text-fg-muted">{t('abr.difference')}</span>
                <span className="font-semibold tabular-nums">{euro(handoverMonth.state.dueCents / 100)}</span>
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-fg-muted">
                      <th scope="col" className="py-1 pe-2 text-start font-medium">{t('abr.handover.weekCol')}</th>
                      <th scope="col" className="py-1 px-2 text-end font-medium">{t('abr.handover.weekDue')}</th>
                      <th scope="col" className="py-1 ps-2 text-end font-medium">{t('abr.handover.weekGiven')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {handoverMonth.weeks.map(week => (
                      <tr key={week.week_number}>
                        <td className="py-1 pe-2 text-start">{getWeekLabel(week.week_number)}</td>
                        <td className="py-1 px-2 text-end tabular-nums">{euro(week.dueCents / 100)}</td>
                        <td className="py-1 ps-2 text-end tabular-nums">
                          {week.givenCents === null ? '–' : euro(week.givenCents / 100)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Field label={t('abr.handover.amount')} hint={t('abr.handover.amountHint')} error={handoverError ?? undefined} required>
                <Input
                  inputMode="decimal"
                  autoComplete="off"
                  value={handoverText}
                  onChange={event => setHandoverText(event.target.value)}
                  disabled={handoverSaving}
                />
              </Field>
              <p className="text-xs text-fg-muted">{t('abr.handover.monthlySplit')}</p>
              {hasWeeklyHandoverAmount(handoverMonth.weeks) && (
                <p className="text-xs text-fg-muted">{t('abr.handover.replacesWeekly')}</p>
              )}
              <p className="text-xs text-fg-muted">{t('abr.handover.recordOnly')}</p>
            </div>
          ) : handoverTarget ? (
            <div className="grid grid-cols-1 gap-4">
              <p className="flex items-center justify-between gap-3 text-sm">
                <span className="text-fg-muted">{t('abr.difference')}</span>
                <span className="font-semibold tabular-nums">{euro(handoverTarget.state.dueCents / 100)}</span>
              </p>
              <Field label={t('abr.handover.amount')} hint={t('abr.handover.amountHint')} error={handoverError ?? undefined} required>
                <Input
                  inputMode="decimal"
                  autoComplete="off"
                  value={handoverText}
                  onChange={event => setHandoverText(event.target.value)}
                  disabled={handoverSaving}
                />
              </Field>
              <p className="text-xs text-fg-muted">{t('abr.handover.recordOnly')}</p>
            </div>
          ) : null}
          <DialogFooter className="sm:justify-between">
            <DialogClose asChild>
              <Button variant="secondary" disabled={handoverSaving}>{t('common.cancel')}</Button>
            </DialogClose>
            <Button onClick={() => void saveHandover()} disabled={handoverSaving || (!handoverTarget && !handoverMonth)}>
              <HandCoins aria-hidden />
              {t('abr.handover.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Off-screen shareable card — mirrors the visible modal, fully theme-aware ── */}
      {detailModalData && (
        <div
          ref={shareableCardRef}
          dir="ltr" lang="de"
          style={{
            position: 'fixed', left: '-9999px', top: 0, zIndex: -1,
            background: isDark ? '#0d1117' : '#ffffff',
            width: 600,
            pointerEvents: 'none',
            fontFamily: "Barlow, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
          }}
        >
          <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: 16 }}>

            {/* Fahrer + Woche/Monat row */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              {/* Fahrer card */}
              <div style={{
                background: isDark ? 'rgba(37,99,235,0.08)' : '#f0f7ff',
                border: isDark ? '1px solid rgba(37,99,235,0.22)' : '1px solid #bfdbfe',
                borderRadius: 12, padding: '14px 16px',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                  <div style={{
                    width: 28, height: 28, borderRadius: 7,
                    background: isDark ? 'rgba(37,99,235,0.15)' : '#dbeafe',
                    border: isDark ? '1px solid rgba(59,130,246,0.3)' : '1px solid #93c5fd',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                  }}>
                    <User style={{ width: 14, height: 14, color: isDark ? '#60a5fa' : '#2563eb' }} />
                  </div>
                  <p style={{ fontSize: 11, fontWeight: 600, color: isDark ? '#93c5fd' : '#1e40af', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{t('common.driver')}</p>
                </div>
                <p style={{ fontSize: 17, fontWeight: 800, color: isDark ? '#f1f5f9' : '#0f172a' }}>{detailModalData.driverName}</p>
              </div>

              {/* Woche / Monat card */}
              <div style={{
                background: isDark ? 'rgba(37,99,235,0.08)' : '#f0f7ff',
                border: isDark ? '1px solid rgba(37,99,235,0.22)' : '1px solid #bfdbfe',
                borderRadius: 12, padding: '14px 16px',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                  <div style={{
                    width: 28, height: 28, borderRadius: 7,
                    background: isDark ? 'rgba(37,99,235,0.15)' : '#dbeafe',
                    border: isDark ? '1px solid rgba(59,130,246,0.3)' : '1px solid #93c5fd',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                  }}>
                    <Calendar style={{ width: 14, height: 14, color: isDark ? '#60a5fa' : '#2563eb' }} />
                  </div>
                  <p style={{ fontSize: 11, fontWeight: 600, color: isDark ? '#93c5fd' : '#1e40af', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                    {detailModalData.weekNumber === 0 ? t('common.month') : t('common.week')}
                  </p>
                </div>
                <p style={{ fontSize: 17, fontWeight: 800, color: isDark ? '#f1f5f9' : '#0f172a' }}>
                  {detailModalData.weekNumber === 0 ? `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}` : getWeekLabel(detailModalData.weekNumber)}
                </p>
              </div>
            </div>

            {/* Zeitraum card */}
            <div style={{
              background: isDark ? 'rgba(255,255,255,0.03)' : '#f8fafc',
              border: isDark ? '1px solid rgba(255,255,255,0.07)' : '1px solid #e2e8f0',
              borderRadius: 12, padding: '14px 16px',
              display: 'flex', alignItems: 'center', gap: 12,
            }}>
              <div style={{
                width: 28, height: 28, borderRadius: 7,
                background: isDark ? 'rgba(234,88,12,0.12)' : '#fef9f0',
                border: isDark ? '1px solid rgba(234,88,12,0.25)' : '1px solid #fed7aa',
                display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
              }}>
                <Calendar style={{ width: 14, height: 14, color: isDark ? '#fb923c' : '#ea580c' }} />
              </div>
              <div>
                <p style={{ fontSize: 11, fontWeight: 600, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 3 }}>{t('common.period')}</p>
                <p style={{ fontSize: 15, fontWeight: 700, color: isDark ? '#e2e8f0' : '#0f172a' }}>
                  {detailModalData.weekStartDate} – {detailModalData.weekEndDate}
                </p>
              </div>
            </div>

            {/* Finanzübersicht */}
            <div style={{ borderTop: isDark ? '1px solid rgba(255,255,255,0.07)' : '1px solid #e2e8f0', paddingTop: 16 }}>
              <p style={{ fontSize: 11, fontWeight: 700, color: isDark ? '#475569' : '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.1em', marginBottom: 14 }}>{t('abr.financialOverview')}</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>

                {/* Bargeld */}
                <div style={{
                  background: isDark ? 'rgba(22,163,74,0.08)' : '#f0fdf4',
                  border: isDark ? '1px solid rgba(22,163,74,0.25)' : '1px solid #bbf7d0',
                  borderRadius: 12, padding: '14px 16px',
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{
                      width: 36, height: 36, borderRadius: 9,
                      background: isDark ? 'rgba(22,163,74,0.14)' : '#dcfce7',
                      border: isDark ? '1px solid rgba(74,222,128,0.25)' : '1px solid #86efac',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}>
                      <DollarSign style={{ width: 18, height: 18, color: isDark ? '#4ade80' : '#16a34a' }} />
                    </div>
                    <div>
                      <p style={{ fontSize: 13, fontWeight: 600, color: isDark ? '#4ade80' : '#15803d' }}>
                        {t('abr.totalCashLabel', { period: detailModalData.weekNumber === 0 ? t('common.month') : t('abr.thisWeek') })}
                      </p>
                      <p style={{ fontSize: 11, color: isDark ? '#166534' : '#86efac', marginTop: 1 }}>{t('bargeld.cashIncome')}</p>
                    </div>
                  </div>
                  <p style={{ fontSize: 22, fontWeight: 900, color: isDark ? '#4ade80' : '#15803d', letterSpacing: '-0.02em' }}>
                    {formatCurrency(detailModalData.totalCash)}
                  </p>
                </div>

                {/* Belege */}
                <div style={{
                  background: isDark ? 'rgba(220,38,38,0.07)' : '#fff7f7',
                  border: isDark ? '1px solid rgba(220,38,38,0.25)' : '1px solid #fecaca',
                  borderRadius: 12, padding: '14px 16px',
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{
                      width: 36, height: 36, borderRadius: 9,
                      background: isDark ? 'rgba(220,38,38,0.13)' : '#fee2e2',
                      border: isDark ? '1px solid rgba(248,113,113,0.25)' : '1px solid #fca5a5',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}>
                      <ReceiptIcon style={{ width: 18, height: 18, color: isDark ? '#f87171' : '#dc2626' }} />
                    </div>
                    <div>
                      <p style={{ fontSize: 13, fontWeight: 600, color: isDark ? '#f87171' : '#b91c1c' }}>{t('abr.belegCount')}</p>
                      <p style={{ fontSize: 11, color: isDark ? '#991b1b' : '#f87171', marginTop: 1 }}>{t('abr.belegeCount', { count: detailModalData.anzahlBelege })}</p>
                    </div>
                  </div>
                  <p style={{ fontSize: 22, fontWeight: 900, color: isDark ? '#f87171' : '#b91c1c', letterSpacing: '-0.02em' }}>
                    {formatCurrency(detailModalData.sumBelege)}
                  </p>
                </div>

                {/* Differenz */}
                {(() => {
                  const pos = detailModalData.difference >= 0;
                  return (
                    <div style={{
                      background: isDark
                        ? pos ? 'rgba(2,132,199,0.08)' : 'rgba(217,119,6,0.08)'
                        : pos ? '#f0f9ff' : '#fffbeb',
                      border: isDark
                        ? `1px solid ${pos ? 'rgba(2,132,199,0.28)' : 'rgba(217,119,6,0.28)'}`
                        : `1px solid ${pos ? '#bae6fd' : '#fde68a'}`,
                      borderRadius: 12, padding: '14px 16px',
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div style={{
                          width: 36, height: 36, borderRadius: 9,
                          background: isDark
                            ? pos ? 'rgba(2,132,199,0.15)' : 'rgba(217,119,6,0.15)'
                            : pos ? '#e0f2fe' : '#fef3c7',
                          border: isDark
                            ? `1px solid ${pos ? 'rgba(56,189,248,0.3)' : 'rgba(251,191,36,0.3)'}`
                            : `1px solid ${pos ? '#7dd3fc' : '#fcd34d'}`,
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                        }}>
                          {pos
                            ? <TrendingUp style={{ width: 18, height: 18, color: isDark ? '#38bdf8' : '#0284c7' }} />
                            : <TrendingDown style={{ width: 18, height: 18, color: isDark ? '#fbbf24' : '#d97706' }} />
                          }
                        </div>
                        <div>
                          <p style={{ fontSize: 13, fontWeight: 600, color: isDark ? (pos ? '#38bdf8' : '#fbbf24') : (pos ? '#0369a1' : '#b45309') }}>
                            {t('abr.difference')}
                          </p>
                          <p style={{ fontSize: 11, color: isDark ? (pos ? '#0c4a6e' : '#78350f') : (pos ? '#38bdf8' : '#fbbf24'), marginTop: 1 }}>
                            {t('abr.differenceHint')}
                          </p>
                        </div>
                      </div>
                      <p style={{ fontSize: 22, fontWeight: 900, letterSpacing: '-0.02em', color: isDark ? (pos ? '#38bdf8' : '#fbbf24') : (pos ? '#0369a1' : '#b45309') }}>
                        {formatCurrency(detailModalData.difference)}
                      </p>
                    </div>
                  );
                })()}

                {renderTankenquoteCard(detailModalData)}

              </div>
            </div>
          </div>
        </div>
      )}

      <Dialog open={detailModalData !== null} onOpenChange={next => { if (!next) setDetailModalData(null); }}>
        {detailModalData && (
          <DialogContent className="max-w-xl">
            <DialogHeader>
              <DialogTitle>{t('abr.detailTitle')}</DialogTitle>
              <DialogDescription>
                {detailModalData.driverName} · {detailModalData.weekNumber === 0
                  ? `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`
                  : getWeekLabel(detailModalData.weekNumber)}
              </DialogDescription>
            </DialogHeader>

            <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-surface border border-line bg-sunken px-4 py-3">
                <dt className="flex items-center gap-2 text-xs font-medium text-fg-muted">
                  <User aria-hidden className="size-4" />
                  {t('common.driver')}
                </dt>
                <dd className="mt-1 font-semibold text-fg">{detailModalData.driverName}</dd>
              </div>
              <div className="rounded-surface border border-line bg-sunken px-4 py-3">
                <dt className="flex items-center gap-2 text-xs font-medium text-fg-muted">
                  <Calendar aria-hidden className="size-4" />
                  {detailModalData.weekNumber === 0 ? t('common.month') : t('common.week')}
                </dt>
                <dd className="mt-1 font-semibold text-fg">
                  {detailModalData.weekNumber === 0
                    ? `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`
                    : getWeekLabel(detailModalData.weekNumber)}
                </dd>
              </div>
              <div className="rounded-surface border border-line bg-sunken px-4 py-3 sm:col-span-2">
                <dt className="flex items-center gap-2 text-xs font-medium text-fg-muted">
                  <CalendarRange aria-hidden className="size-4" />
                  {t('common.period')}
                </dt>
                <dd className="mt-1 font-semibold tabular-nums text-fg">
                  {detailModalData.weekStartDate} – {detailModalData.weekEndDate}
                </dd>
              </div>
            </dl>

            <section aria-labelledby="abr-finance" className="grid grid-cols-1 gap-2">
              <h3 id="abr-finance" className="text-xs font-semibold uppercase tracking-wide text-fg-muted">
                {t('abr.financialOverview')}
              </h3>
              {financeRow(
                'positive',
                DollarSign,
                t('abr.totalCash', { period: detailModalData.weekNumber === 0 ? t('common.month') : t('abr.thisWeek') }),
                t('bargeld.cashIncome'),
                euro(detailModalData.totalCash),
              )}
              {financeRow(
                'critical',
                ReceiptIcon,
                t('abr.belegCount'),
                t('abr.belegeCount', { count: detailModalData.anzahlBelege }),
                euro(detailModalData.sumBelege),
              )}
              {(() => {
                const pos = detailModalData.difference >= 0;
                return financeRow(
                  pos ? 'brand' : 'caution',
                  pos ? TrendingUp : TrendingDown,
                  t('abr.difference'),
                  t('abr.differenceHint'),
                  euro(detailModalData.difference),
                );
              })()}
              {(() => {
                const quote = calcTankenquote(detailModalData.tankenBrutto, detailModalData.umsatzNetto);
                return financeRow(
                  'neutral',
                  Fuel,
                  t('abr.tankenquote'),
                  null,
                  quote !== null ? formatPercent(quote) : '—',
                );
              })()}
            </section>

            {/* `min-w-0` on the footer and `flex-wrap` on the button row: a grid
                item's min-width is `auto`, so a row of buttons wider than the
                dialog does not shrink — it paints outside the panel, which is
                what the owner saw. Wrapping is what a narrow dialog needs, and
                the footer must be allowed to shrink for wrapping to happen. */}
            <DialogFooter className="min-w-0 sm:justify-between">
              <div className="grid grid-cols-1 gap-2 sm:flex sm:flex-wrap">
                <Button onClick={handleSendToDriver} disabled={isSharing}>
                  <Mail aria-hidden />
                  {isSharing ? t('abr.creatingImage') : t('abr.mail.sendToDriver')}
                </Button>
                <Button variant="secondary" onClick={handleCopyImage} disabled={isSharing}>
                  <Copy aria-hidden />
                  {isSharing ? t('abr.creatingImage') : t('common.copy')}
                </Button>
                <Button variant="secondary" onClick={handleDownloadImage} disabled={isSharing}>
                  <Download aria-hidden />
                  {isSharing ? t('abr.creatingImage') : t('common.download')}
                </Button>
              </div>
              <DialogClose asChild>
                <Button variant="ghost">{t('common.close')}</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
