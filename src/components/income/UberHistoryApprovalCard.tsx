/**
 * The company administrator's review of the Uber history rebuild (owner,
 * 01.12.2026). The server stages Uber's days by itself; this card shows what
 * the rebuild would do and says yes to all weeks at once. There is no
 * week-by-week choice.
 *
 * Rendered only for a company administrator and only while the plan waits: a
 * non-administrator never calls the read, and any refusal, error, malformed
 * answer or other phase draws nothing. The yes carries exactly the fingerprint
 * of the report on screen; a report that changed since is read again.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { DownloadCloud } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useTranslation } from '../../contexts/LanguageContext';
import type { TranslationKey } from '../../i18n';
import { Alert, Button, ConfirmDialog, formatDate, formatEuroCents, formatNumber } from '../ui';
import {
  HAND_HELD_KEYS, HELD_WEEKLY_KEYS, approveUberHistory, fetchUberHistoryCompanyReport,
  type ApproveReason, type UberHistoryView,
} from '../../lib/uberHistoryApproval';

type Waiting = { fingerprint: string; view: UberHistoryView };
type Notice = { tone: 'positive' | 'caution' | 'critical'; key: TranslationKey };

const NOTICE_FOR: Record<Exclude<ApproveReason, 'approved'> | 'approved' | 'failed', Notice> = {
  approved: { tone: 'positive', key: 'inc.uberHistory.approval.outcome.approved' },
  report_changed: { tone: 'caution', key: 'inc.uberHistory.approval.outcome.report_changed' },
  not_waiting: { tone: 'caution', key: 'inc.uberHistory.approval.outcome.not_waiting' },
  not_authorized: { tone: 'critical', key: 'inc.uberHistory.approval.outcome.not_authorized' },
  platform_session_not_allowed: { tone: 'critical', key: 'inc.uberHistory.approval.outcome.platform_session_not_allowed' },
  failed: { tone: 'critical', key: 'inc.uberHistory.approval.outcome.failed' },
};

export function UberHistoryApprovalCard() {
  const { t } = useTranslation();
  const { isAdmin } = useAuth();
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [showWeeks, setShowWeeks] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    const result = await fetchUberHistoryCompanyReport();
    if (!alive.current) return;
    setWaiting(result.kind === 'waiting' ? { fingerprint: result.fingerprint, view: result.view } : null);
  }, []);

  useEffect(() => {
    alive.current = true;
    if (isAdmin) void load();
    return () => { alive.current = false; };
  }, [isAdmin, load]);

  const approve = async () => {
    if (!waiting || sending) return;
    setSending(true);
    const answer = await approveUberHistory(waiting.fingerprint);
    if (!alive.current) return;
    setSending(false);
    const reason = answer.kind === 'answered' ? answer.reason : 'failed';
    setNotice(NOTICE_FOR[reason]);
    if (reason === 'approved') setWaiting(null);
    else if (reason === 'report_changed' || reason === 'not_waiting') await load();
  };

  if (!isAdmin) return null;
  return (
    <section className="grid grid-cols-1 gap-3 font-ui" aria-label={t('inc.uberHistory.approval.title')}>
      {notice && <Alert tone={notice.tone}>{t(notice.key)}</Alert>}
      {waiting && (
        <Report
          view={waiting.view}
          sending={sending}
          showWeeks={showWeeks}
          onToggleWeeks={() => setShowWeeks(v => !v)}
          onApprove={() => setConfirmOpen(true)}
        />
      )}
      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => { void approve(); }}
        title={t('inc.uberHistory.approval.confirm.title')}
        description={t('inc.uberHistory.approval.confirm.body')}
        confirmLabel={t('inc.uberHistory.approval.approve')}
        tone="primary"
      />
    </section>
  );
}

interface ReportProps {
  view: UberHistoryView;
  sending: boolean;
  showWeeks: boolean;
  onToggleWeeks: () => void;
  onApprove: () => void;
}

const amount = (cents: number) => formatEuroCents(cents);
const count = (n: number) => formatNumber(n);

function Report({ view, sending, showWeeks, onToggleWeeks, onApprove }: ReportProps) {
  const { t } = useTranslation();
  return (
    <Alert
      tone="brand"
      icon={DownloadCloud}
      title={t('inc.uberHistory.approval.title')}
      action={<Button size="sm" disabled={sending} loading={sending} onClick={onApprove}>{t('inc.uberHistory.approval.approve')}</Button>}
    >
      <div className="grid grid-cols-1 gap-3 tabular-nums">
        {view.weeksChangedSinceApproval > 0 && (
          <p className="font-semibold text-fg">
            {t('inc.uberHistory.approval.changedSinceApproval', { count: count(view.weeksChangedSinceApproval) })}
          </p>
        )}
        <p>
          {t('inc.uberHistory.approval.intro', {
            from: formatDate(view.from), to: formatDate(view.to), days: count(view.daysTotal),
          })}
        </p>
        <ReplacedBlock view={view} />
        <HeldBlock view={view} />
        <HandBlock view={view} />
        <ChangedBlock view={view} />
        <WeeksBlock view={view} open={showWeeks} onToggle={onToggleWeeks} />
      </div>
    </Alert>
  );
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="font-semibold text-fg">{title}</p>
      <ul className="mt-1 grid list-disc gap-0.5 ps-5">{children}</ul>
    </div>
  );
}

function ReplacedBlock({ view }: { view: UberHistoryView }) {
  const { t, tPlural } = useTranslation();
  const r = view.replaced;
  return (
    <Block title={t('inc.uberHistory.approval.replaced.title')}>
      <li>
        {tPlural(
          { one: 'inc.uberHistory.approval.replaced.weeklyRows.one', other: 'inc.uberHistory.approval.replaced.weeklyRows.other' },
          r.weeklyRows, { count: count(r.weeklyRows) },
        )}
      </li>
      <li>{t('inc.uberHistory.approval.replaced.removed', { rows: count(r.rowsDeleted), amount: amount(r.centsDeleted) })}</li>
      <li>{t('inc.uberHistory.approval.replaced.written', { rows: count(r.rowsInserted), amount: amount(r.centsInserted) })}</li>
    </Block>
  );
}

function HeldBlock({ view }: { view: UberHistoryView }) {
  const { t } = useTranslation();
  const held = HELD_WEEKLY_KEYS.filter(key => view.heldWeeklyRows[key] > 0);
  const extra = view.daysIncomplete > 0 || view.keptReportedEmpty > 0 || view.keptTypeMissing > 0;
  if (held.length === 0 && !extra) return null;
  return (
    <Block title={t('inc.uberHistory.approval.held.title')}>
      {held.map(key => (
        <li key={key}>
          {t(`inc.uberHistory.approval.held.${key}`, { count: count(view.heldWeeklyRows[key]) })}
          {key === 'sum_differs' && (
            <>
              {' '}
              {t('inc.uberHistory.approval.held.sumDiffersFigures', {
                stored: amount(view.sumDiffers.storedCents), uber: amount(view.sumDiffers.uberCents),
              })}
            </>
          )}
        </li>
      ))}
      {view.daysIncomplete > 0 && <li>{t('inc.uberHistory.approval.held.incompleteDays', { count: count(view.daysIncomplete) })}</li>}
      {view.keptReportedEmpty > 0 && <li>{t('inc.uberHistory.approval.held.reportedEmpty', { count: count(view.keptReportedEmpty) })}</li>}
      {view.keptTypeMissing > 0 && <li>{t('inc.uberHistory.approval.held.typeMissing', { count: count(view.keptTypeMissing) })}</li>}
    </Block>
  );
}

function HandBlock({ view }: { view: UberHistoryView }) {
  const { t } = useTranslation();
  const held = HAND_HELD_KEYS.filter(key => view.handHeld[key].rows > 0);
  if (view.handCopies.rows === 0 && held.length === 0) return null;
  return (
    <Block title={t('inc.uberHistory.approval.hand.title')}>
      {view.handCopies.rows > 0 && (
        <li>{t('inc.uberHistory.approval.hand.archived', { rows: count(view.handCopies.rows), amount: amount(view.handCopies.cents) })}</li>
      )}
      {held.map(key => (
        <li key={key}>
          {t(`inc.uberHistory.approval.hand.held.${key}`, {
            rows: count(view.handHeld[key].rows), amount: amount(view.handHeld[key].cents),
          })}
        </li>
      ))}
    </Block>
  );
}

function ChangedBlock({ view }: { view: UberHistoryView }) {
  const { t } = useTranslation();
  const c = view.changedDays;
  if (c.count === 0) return null;
  return (
    <Block title={t('inc.uberHistory.approval.changed.title')}>
      <li>
        {t('inc.uberHistory.approval.changed.figures', {
          count: count(c.count), before: amount(c.centsBefore), after: amount(c.centsAfter),
        })}
      </li>
      <li>{t('inc.uberHistory.approval.changed.largestDrop', { amount: amount(c.largestDropCents) })}</li>
    </Block>
  );
}

function WeeksBlock({ view, open, onToggle }: { view: UberHistoryView; open: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  if (view.weeks.length === 0) return null;
  const heads = ['replaced', 'held', 'changed', 'incomplete', 'handCopies', 'handHeld'] as const;
  return (
    <div>
      <Button variant="ghost" size="sm" aria-expanded={open} onClick={onToggle}>
        {t(open ? 'inc.uberHistory.approval.weeks.hide' : 'inc.uberHistory.approval.weeks.show', { count: count(view.weeks.length) })}
      </Button>
      {open && (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-start text-[12.5px]">
            <caption className="sr-only">{t('inc.uberHistory.approval.weeks.caption')}</caption>
            <thead>
              <tr className="text-fg-muted">
                <th scope="col" className="py-1 pe-3 text-start font-semibold">{t('inc.uberHistory.approval.weeks.week')}</th>
                {heads.map(h => (
                  <th key={h} scope="col" className="px-2 py-1 text-end font-semibold">{t(`inc.uberHistory.approval.weeks.${h}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {view.weeks.map(w => (
                <tr key={w.monday} className="border-t border-edge">
                  <th scope="row" className="whitespace-nowrap py-1 pe-3 text-start font-normal">
                    {t('inc.uberHistory.approval.weeks.from', { date: formatDate(w.monday) })}
                  </th>
                  {[w.replacedWeeklyRows, w.heldWeeklyRows, w.changedDays, w.daysIncomplete, w.handCopyRows, w.handHeldRows].map((n, i) => (
                    <td key={heads[i]} className="px-2 py-1 text-end">{count(n)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
