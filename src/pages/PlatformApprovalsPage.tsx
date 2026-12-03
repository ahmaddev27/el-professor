import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useToast } from '../contexts/ToastContext';
import {
  CheckCircle, XCircle, RefreshCw, Activity, ClipboardCheck, Gift,
} from 'lucide-react';
import { callPlatformRpc } from '../lib/platformRpc';
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { ADMIN_BASE } from '../lib/adminGate';
import { useTranslation } from '../contexts/LanguageContext';
import {
  Alert, Badge, Button, Card, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, EmptyState, Field, PageHeader, cn,
} from '../components/ui';
import { controlFrameClass } from '../components/ui/Input';
import { usePlatformCompanies, type CompanyRow } from '../hooks/usePlatformCompanies';
import { COMPANY_LINK_CLASS, PlanBadge } from '../components/admin/platformCompanyLook';

/*
  Freigaben, a page of its own (panel r1, 02.12.2026). It was a tab of the
  panel's home; the queue, the table of every company's approval state and the
  reject dialog moved here unchanged, with the handlers behind them.

  A page rather than a filter on Unternehmen: the company list filters on
  `companies.status`, and approval is `approval_status`, a different column
  with its own actions; and a page has its own address, so the navigation can
  mark it and the topbar can name it, which a filter state could not.

  Approval decisions only (panel r2, 03.12.2026): Freischalten and Ablehnen.
  Sperren (platform_company_set_approval 'suspend') and Reaktivieren
  (platform_company_lifecycle) left this table for the Lebenszyklus buttons on
  the company page's Aktionen tab, the one control for a company's state; and
  "Im Unternehmen öffnen" lives on the company page's header and the list row
  only. Each row's name still links to its company page.
*/

export default function PlatformApprovalsPage() {
  const { platformCan } = useSuperAdmin();
  // What the platform role may do, from platform_whoami(). Actions a role lacks
  // are not drawn; the database refuses them regardless.
  const canLifecycle = platformCan('companies.lifecycle');
  const { showToast } = useToast();
  const { t } = useTranslation();

  const { companies, companiesKnown, loading, refreshing, load } = usePlatformCompanies({ readCountsOnOpen: false });
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [rejectModal, setRejectModal] = useState<{ company: CompanyRow } | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const handleApprove = async (company: CompanyRow) => {
    setApprovingId(company.id);
    try {
      // Exactly what this screen wrote before: the approval columns and nothing
      // else. No code and no mail at approval (the owner's decision of
      // 15.09.2026); the approving account comes from the caller's own token.
      await callPlatformRpc('platform_company_set_approval', { p_company_id: company.id, p_decision: 'approve' });
      showToast('success', t('sa.dash.toast.approved', { name: company.name }));
      load(true);
    } catch (err: any) {
      showToast('error', err.message || t('common.error'));
    } finally {
      setApprovingId(null);
    }
  };

  const handleReject = async () => {
    if (!rejectModal) return;
    const company = rejectModal.company;
    setApprovingId(company.id);
    try {
      await callPlatformRpc('platform_company_set_approval', {
        p_company_id: company.id,
        p_decision: 'reject',
        p_reason: rejectReason.trim() || null,
      });
      showToast('success', t('sa.dash.toast.rejected', { name: company.name }));
      setRejectModal(null);
      setRejectReason('');
      load(true);
    } catch (err: any) {
      showToast('error', err.message || t('common.error'));
    } finally {
      setApprovingId(null);
    }
  };

  const pendingCompanies = companies.filter(c => c.approval_status === 'pending');

  // ── Presentation (panel r1) ───────────────────────────────────────────────
  // Everything above is the logic the home carried for this tab. Everything
  // below only draws.

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <RefreshCw aria-hidden size={24} className="text-fg-subtle motion-safe:animate-spin" />
      </div>
    );
  }

  return (
    <>
    <div className="space-y-6 pb-10 font-ui">
      <PageHeader
        title={t('admin.approvals.title')}
        description={t('admin.approvals.subtitle')}
        actions={
          <Button variant="secondary" onClick={() => { load(true); }} disabled={refreshing}>
            <RefreshCw aria-hidden className={refreshing ? 'motion-safe:animate-spin' : ''} />
            {t('common.update')}
          </Button>
        }
      />

      {!loading && !companiesKnown && (
        <Alert tone="caution" className="font-ui" title={t('admin.read.failedTitle')}>
          {t('admin.read.failed')}
        </Alert>
      )}

        {/* A failed read with nothing read before is the Alert alone: an empty
            queue and an empty table would claim there is nothing to decide. A
            list kept from an earlier read is drawn under the Alert, which says
            it is unconfirmed, and the queue's "no open requests" waits for a
            read that succeeded (panel r2). */}
        {(companiesKnown || companies.length > 0) && (
        <div className="space-y-4">
          <Card>
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <div className="flex items-center gap-2">
                <ClipboardCheck aria-hidden size={16} className="text-caution" />
                <h3 className="text-sm font-semibold text-fg">
                  {t('sa.dash.pendingApprovals')}
                </h3>
                {pendingCompanies.length > 0 && (
                  <Badge tone="caution" className="font-bold">{pendingCompanies.length}</Badge>
                )}
              </div>
            </div>
            {pendingCompanies.length === 0 ? (
              companiesKnown && <EmptyState icon={CheckCircle} size="sm" title={t('sa.dash.noPendingRequests')} />
            ) : (
              <div className="divide-y divide-line">
                {pendingCompanies.map(c => (
                  <div key={c.id} className="flex flex-wrap items-center gap-4 px-5 py-4">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-control bg-caution-soft text-sm font-bold text-caution">
                      {c.name.charAt(0).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-fg"><Link to={`${ADMIN_BASE}/companies/${c.id}`} className={COMPANY_LINK_CLASS}>{c.name}</Link></p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2">
                        <PlanBadge plan={c.plan ?? 'basic'} />
                        <span className="text-[11px] text-fg-subtle">
                          {t('sa.dash.carsCount', { count: c.subscription_car_limit })} · {t(c.billing_cycle === 'yearly' ? 'sa.dash.cycle.yearly' : 'sa.dash.cycle.monthly')}
                        </span>
                        {c.referral_code_used && (
                          <Badge tone="positive" className="font-mono">
                            <Gift aria-hidden /> {c.referral_code_used}
                          </Badge>
                        )}
                        <span className="text-[11px] text-fg-subtle">
                          {t('sa.dash.registeredAt', { date: format(new Date(c.created_at), 'dd. MMM yyyy HH:mm', { locale: de }) })}
                        </span>
                      </div>
                    </div>
                    {canLifecycle && (
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        size="sm"
                        onClick={() => handleApprove(c)}
                        disabled={approvingId === c.id}
                      >
                        {approvingId === c.id ? <RefreshCw aria-hidden className="motion-safe:animate-spin" /> : <CheckCircle aria-hidden />}
                        {t('sa.dash.approve')}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        className="text-critical"
                        onClick={() => { setRejectModal({ company: c }); setRejectReason(''); }}
                        disabled={approvingId === c.id}
                      >
                        <XCircle aria-hidden />
                        {t('sa.dash.reject')}
                      </Button>
                    </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>

          {/* Approved / rejected / suspended table */}
          <Card>
            <div className="flex items-center gap-2 border-b border-line px-5 py-4">
              <Activity aria-hidden size={16} className="text-fg-subtle" />
              <h3 className="text-sm font-semibold text-fg">{t('sa.dash.allApprovalStatuses')}</h3>
            </div>
            <div className="relative overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line bg-wash">
                    {([
                      'sa.dash.col.company', 'sa.dash.col.approval',
                      'sa.dash.col.registered', 'sa.dash.col.referralCode',
                    ] as const).map((h, i) => (
                      <th key={i} className="whitespace-nowrap px-4 py-3 text-start text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{t(h)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {companies.filter(c => c.status !== 'deleted').map(c => {
                    const ap = c.approval_status;
                    /*
                      Suspension is `companies.status` since 20260919150000
                      (plan 3.F step U1), and this table has no status column —
                      it renders one badge, from the approval status. So the
                      badge asks the suspension first: without this a suspended
                      company would go on reading green *Genehmigt*. Lifting a
                      suspension is the company page's Reaktivieren (panel r2).
                    */
                    const suspended = c.status === 'suspended';
                    const apTone = suspended || ap === 'rejected' ? 'critical'
                      : ap === 'approved' ? 'positive'
                        : ap === 'pending' ? 'caution' : 'critical';
                    const apLabel = t(
                      suspended ? 'sa.dash.approval.suspended'
                        : ap === 'approved' ? 'sa.dash.approval.approved'
                          : ap === 'pending' ? 'sa.dash.approval.pending'
                            : ap === 'rejected' ? 'sa.dash.approval.rejected'
                              : 'sa.dash.approval.suspended',
                    );
                    return (
                      <tr key={c.id} className="border-b border-line">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <div className="flex size-7 shrink-0 items-center justify-center rounded-tight bg-brand-soft text-xs font-bold text-brand-text">
                              {c.name.charAt(0).toUpperCase()}
                            </div>
                            <Link to={`${ADMIN_BASE}/companies/${c.id}`} className={cn('text-sm font-medium text-fg', COMPANY_LINK_CLASS)}>{c.name}</Link>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <Badge tone={apTone}>{apLabel}</Badge>
                            {canLifecycle && !suspended && ap === 'rejected' && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="text-positive"
                                onClick={() => handleApprove(c)}
                                disabled={approvingId === c.id}
                              >
                                {t('sa.dash.approve')}
                              </Button>
                            )}
                            {canLifecycle && !suspended && ap === 'pending' && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="text-positive"
                                onClick={() => handleApprove(c)}
                                disabled={approvingId === c.id}
                              >
                                {approvingId === c.id ? '…' : t('sa.dash.approve')}
                              </Button>
                            )}
                          </div>
                          {c.rejection_reason && (
                            <p className="mt-1 max-w-xs truncate text-[11px] text-fg-subtle" title={c.rejection_reason}>
                              {t('sa.dash.reasonPrefix', { reason: c.rejection_reason })}
                            </p>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs tabular-nums text-fg-subtle">
                          {format(new Date(c.created_at), 'dd.MM.yyyy', { locale: de })}
                        </td>
                        <td className="px-4 py-3">
                          {c.referral_code_used ? (
                            <Badge tone="positive" className="font-mono">{c.referral_code_used}</Badge>
                          ) : (
                            <span className="text-fg-subtle">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
        )}
    </div>

    {/* ── Reject Modal ──────────────────────────────────────────────────────── */}
    {rejectModal && (
      <Dialog open onOpenChange={open => { if (!open && approvingId !== rejectModal.company.id) { setRejectModal(null); setRejectReason(''); } }}>
        <DialogContent className="max-w-md" onInteractOutside={event => event.preventDefault()}>
          <DialogHeader>
            <DialogTitle>{t('sa.dash.rejectModal.title')}</DialogTitle>
            <DialogDescription>
              {/* Split so the company name keeps its bold emphasis; the two halves
                  sit either side of the name in both languages. */}
              {t('sa.dash.rejectModal.questionPrefix')}
              <strong className="text-fg">{rejectModal.company.name}</strong>
              {t('sa.dash.rejectModal.questionSuffix')}
            </DialogDescription>
          </DialogHeader>
          <Field label={t('sa.dash.rejectModal.reasonLabel')} id="reject-company-reason">
            <textarea
              id="reject-company-reason"
              value={rejectReason}
              onChange={e => setRejectReason(e.target.value)}
              rows={3}
              placeholder={t('sa.dash.rejectModal.reasonPlaceholder')}
              className={cn(controlFrameClass, 'h-auto min-h-0 resize-none py-2 [@media(pointer:coarse)]:h-auto')}
            />
          </Field>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              onClick={() => { setRejectModal(null); setRejectReason(''); }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={handleReject}
              disabled={approvingId === rejectModal.company.id}
            >
              {approvingId === rejectModal.company.id ? t('sa.dash.rejecting') : t('sa.dash.reject')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )}
  </>
  );
}
