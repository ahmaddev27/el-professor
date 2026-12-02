import { useState, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useToast } from '../contexts/ToastContext';
import {
  CheckCircle, XCircle, ExternalLink, RefreshCw, Activity, ClipboardCheck, Gift,
} from 'lucide-react';
import { callPlatformRpc } from '../lib/platformRpc';
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { contextRefusalMessage } from '../lib/supportSession';
import { ADMIN_BASE, TENANT_HOME } from '../lib/adminGate';
import { useTranslation } from '../contexts/LanguageContext';
import {
  Alert, Badge, Button, Card, ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, EmptyState, Field, PageHeader, cn,
} from '../components/ui';
import { controlFrameClass } from '../components/ui/Input';
import { usePlatformCompanies, type CompanyRow } from '../hooks/usePlatformCompanies';
import { COMPANY_LINK_CLASS, PlanBadge } from '../components/admin/platformCompanyLook';

/*
  Freigaben, a page of its own (panel r1, 02.12.2026). It was a tab of the
  panel's home; the queue, the table of every company's approval state, the
  reject dialog and the suspend confirmation moved here unchanged, with the
  handlers behind them.

  A page rather than a filter on Unternehmen: the company list filters on
  `companies.status`, and approval is `approval_status`, a different column
  with its own actions (approve, reject, suspend, reactivate); and a page has
  its own address, so the navigation can mark it and the topbar can name it,
  which a filter state could not.
*/

export default function PlatformApprovalsPage() {
  const { openCompany, platformCan } = useSuperAdmin();
  // What the platform role may do, from platform_whoami(). Actions a role lacks
  // are hidden; the database refuses them regardless.
  const canLifecycle = platformCan('companies.lifecycle');
  const canOpenCompany = platformCan('business.read');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const { t } = useTranslation();

  // Entering a company opens a **read** context on it (plan 3.4b): since
  // 20260917140000 the database answers a platform account with the context's
  // company and nothing else, so navigating without one renders every tenant
  // screen against rows it cannot read — and PlatformAccountGuard bounces it
  // straight back. Writing needs the support session the bar offers inside the
  // company; opening one here would ask for a justification before anyone knows
  // whether one is needed.
  //
  // Declared *after* navigate and t, deliberately: a useCallback dependency
  // array is evaluated where it is written, so naming either of them above its
  // own const is a use-before-declaration. That was four errors — the exact
  // four the ratchet caught — and a render-time ReferenceError on the panel's
  // landing page, which no type error would have described.
  const enterCompany = useCallback(async (company: any) => {
    try {
      await openCompany(company, 'view');
      navigate(TENANT_HOME);
    } catch (error) {
      showToast('error', contextRefusalMessage(error, t));
    }
  }, [openCompany, navigate, showToast, t]);

  const { companies, companiesKnown, loading, refreshing, load } = usePlatformCompanies({ readCountsOnOpen: false });
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [rejectModal, setRejectModal] = useState<{ company: CompanyRow } | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [suspendConfirm, setSuspendConfirm] = useState<CompanyRow | null>(null);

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

  const handleSuspendApproval = async (company: CompanyRow) => {
    try {
      await callPlatformRpc('platform_company_set_approval', { p_company_id: company.id, p_decision: 'suspend' });
      showToast('success', t('sa.dash.toast.approvalSuspended', { name: company.name }));
      load(true);
    } catch (err: any) {
      showToast('error', err.message || t('common.error'));
    }
  };

  /**
   * The way back from a suspension.
   *
   * Since 20260919150000 `platform_company_set_approval('suspend')` writes
   * `companies.status`, so approval is not what was taken away and re-approving
   * would leave the company suspended behind a green badge. This is the same
   * RPC the lifecycle menu on CompaniesPage calls, which also lifts the
   * `suspended` state from the company's users.
   */
  const handleReactivate = async (company: CompanyRow) => {
    // approvingId is what the button's `disabled` reads; without setting it the
    // busy state is dead and a double click fires two reactivate calls.
    setApprovingId(company.id);
    try {
      await callPlatformRpc('platform_company_lifecycle', { p_company_id: company.id, p_action: 'reactivate' });
      showToast('success', t('sa.companies.toast.reactivated', { name: company.name }));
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
              <EmptyState icon={CheckCircle} size="sm" title={t('sa.dash.noPendingRequests')} />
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
                    <div className={`${canLifecycle ? 'flex' : 'hidden'} shrink-0 items-center gap-2`}>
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
                      'sa.dash.col.registered', 'sa.dash.col.referralCode', null,
                    ] as const).map((h, i) => (
                      <th key={i} className="whitespace-nowrap px-4 py-3 text-start text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{h ? t(h) : ''}</th>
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
                      badge asks the suspension first: without this a company
                      suspended from this very table would go on reading green
                      *Genehmigt*, keep offering *Sperren*, and lose its way
                      back, because the reactivate button below was keyed on an
                      `approval_status` value that no longer occurs.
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
                            {canLifecycle && ap === 'approved' && !suspended && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="hover:text-critical"
                                onClick={() => setSuspendConfirm(c)}
                              >
                                {t('sa.dash.suspend')}
                              </Button>
                            )}
                            {/*
                              The way back from a suspension is `reactivate`,
                              not `approve`: approval is not what was taken
                              away, and re-approving an already-approved company
                              would leave it suspended with a green badge.
                            */}
                            {canLifecycle && suspended && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="text-positive"
                                onClick={() => handleReactivate(c)}
                                disabled={approvingId === c.id}
                              >
                                {approvingId === c.id ? '…' : t('sa.lifecycle.reactivate.confirm')}
                              </Button>
                            )}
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
                        <td className="px-4 py-3">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="[&[hidden]]:hidden"
                            aria-label={t('sa.dash.openCompany')}
                            hidden={!canOpenCompany} onClick={() => { void enterCompany(c as any); }}
                          >
                            <ExternalLink aria-hidden className="rtl:-scale-x-100" />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
    </div>

    <ConfirmDialog
      open={suspendConfirm !== null}
      onClose={() => setSuspendConfirm(null)}
      onConfirm={() => { if (suspendConfirm) void handleSuspendApproval(suspendConfirm); }}
      title={t('sa.lifecycle.suspend.title')}
      description={suspendConfirm ? t('sa.dash.suspendConfirm.description', { name: suspendConfirm.name }) : ''}
      confirmLabel={t('sa.lifecycle.suspend.confirm')}
    />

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
