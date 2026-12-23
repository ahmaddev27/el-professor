import { useState } from 'react';
import { FileText } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useTranslation } from '../../contexts/LanguageContext';
import { useCompanyScope } from '../../hooks/useCompanyScope';
import { Button } from '../ui';
import IncomeInvoiceDialog from './IncomeInvoiceDialog';
import IncomeInvoiceList from './IncomeInvoiceList';

/**
 * The create button and the register, for the Umsätze page. Every RPC that
 * writes refuses a platform context, so the controls are drawn for a member of
 * the company alone.
 */
export function useIncomeInvoiceSection() {
  const { t } = useTranslation();
  const { isAdmin } = useAuth();
  const scope = useCompanyScope();
  const [open, setOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const companyId = scope.companyId;
  const canWrite = scope.kind === 'own' && scope.can('income', 'edit');

  const createButton = canWrite && companyId ? (
    <Button variant="secondary" onClick={() => setOpen(true)}>
      <FileText aria-hidden />
      {t('inc.invoice.action.create')}
    </Button>
  ) : null;

  const section = companyId ? (
    <>
      <IncomeInvoiceList companyId={companyId} canWrite={canWrite} isAdmin={isAdmin} reloadKey={reloadKey} />
      {open && canWrite ? (
        <IncomeInvoiceDialog
          companyId={companyId} isAdmin={isAdmin} onClose={() => setOpen(false)}
          onIssued={() => setReloadKey(key => key + 1)}
        />
      ) : null}
    </>
  ) : null;

  return { createButton, section };
}
