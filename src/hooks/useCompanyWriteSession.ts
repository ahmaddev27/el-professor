import { useCallback } from 'react';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useToast } from '../contexts/ToastContext';
import { useTranslation } from '../contexts/LanguageContext';
import { fetchPlatformAccess, openCompanyContext } from '../lib/supportSessionClient';
import { withCompanyWriteSession, type CompanyWriteSessionPurpose } from '../lib/companyWriteSession';

/*
  Since 3.13a `manage-users` acts for a platform account only on the company of
  its open support session, so the two flows here that create an account for a
  company — the wizard's first administrator and "Benutzer hinzufügen" — open
  an audited support session on that company themselves, with a fixed reason,
  around the one `create` call (`withCompanyWriteSession`, which also decides
  when to reuse a session and when to refuse).

  The session is opened with the raw client rather than the provider's
  `openCompany`, so nothing is installed: no bar appears and `effectiveCompanyId`
  never moves. It is closed with the provider's `closeCompany`, which marks the
  close as intended (no "session ended" notice) and re-asks `platform_whoami()`,
  so the provider follows even if a focus re-ask saw the session meanwhile. A
  refusal re-asks too, so the bar shows the session the operator has to end.

  Resolves the write's value, or `undefined` when the flow refused — the refusal
  is then already on screen. Throws the write's own error, or the database's
  refusal to open the session, for the caller to show with
  `contextRefusalMessage` (a sentence, never a reason code).
*/
export function useCompanyWriteSession() {
  const { closeCompany, reloadPlatformAccess } = useSuperAdmin();
  const { showToast } = useToast();
  const { t } = useTranslation();

  return useCallback(async <T,>(
    companyId: string,
    purpose: CompanyWriteSessionPurpose,
    act: () => Promise<T>,
  ): Promise<T | undefined> => {
    const outcome = await withCompanyWriteSession(companyId, purpose, {
      currentAccess: fetchPlatformAccess,
      open: async (id, reason) => { await openCompanyContext(id, 'support', reason); },
      close: closeCompany,
    }, act);

    if (!outcome.ok) {
      reloadPlatformAccess();
      showToast('error', t(outcome.refusal === 'view_open'
        ? 'sa.companies.session.viewOpen'
        : 'sa.companies.session.otherCompanyOpen'));
      return undefined;
    }
    if (outcome.closeFailed) {
      showToast('warning', t('sa.companies.session.closeFailed'));
    }
    return outcome.value;
  }, [closeCompany, reloadPlatformAccess, showToast, t]);
}
