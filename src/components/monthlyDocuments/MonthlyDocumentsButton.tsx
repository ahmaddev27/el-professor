import { useState } from 'react';
import { Mail } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useTranslation } from '../../contexts/LanguageContext';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import { useCompanyScope } from '../../hooks/useCompanyScope';
import { mayRequestMonthlyDocuments } from '../../lib/monthlyDocuments';
import { cashLedgerInScope } from '../../utils/salaryCashReceiptFlow';
import { Button } from '../ui';
import MonthlyDocumentsDialog from './MonthlyDocumentsDialog';

/** The button and its dialog, for the Dokumente page. A missing right hides it. */
export default function MonthlyDocumentsButton() {
  const { t } = useTranslation();
  const { companyId: ownCompanyId, isAdmin } = useAuth();
  const {
    effectiveCompanyId, isViewingAsCompany, platformReadsCompanyData, ownCompanyReadable,
  } = useSuperAdmin();
  const scope = useCompanyScope();
  const [open, setOpen] = useState(false);
  // The till's own scope, as the Bargeldbestand page asks it.
  const ledgerInScope = cashLedgerInScope({
    companyId: ownCompanyId, effectiveCompanyId, isViewingAsCompany, platformReadsCompanyData, ownCompanyReadable,
  });
  const allowed = mayRequestMonthlyDocuments({ scopeKind: scope.kind, can: scope.can, ledgerInScope });
  if (!allowed || !effectiveCompanyId) return null;

  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Mail aria-hidden />
        {t('mdoc.action')}
      </Button>
      {open ? (
        <MonthlyDocumentsDialog
          companyId={effectiveCompanyId}
          ledgerInScope={ledgerInScope}
          isAdmin={isAdmin}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
