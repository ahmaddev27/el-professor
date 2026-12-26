import { useState } from 'react';
import { FileText } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useTranslation } from '../../contexts/LanguageContext';
import { useCompanyScope } from '../../hooks/useCompanyScope';
import { Button } from '../ui';
import IncomeExportDialog from './IncomeExportDialog';

/**
 * The button and its dialog, for the Umsätze page. The export only reads, so
 * whoever may see the page's income may use it, a support session included.
 */
export function useIncomeExportSection() {
  const { t } = useTranslation();
  const { isAdmin } = useAuth();
  const scope = useCompanyScope();
  const [open, setOpen] = useState(false);
  const allowed = scope.can('income', 'view');

  const exportButton = allowed ? (
    <Button variant="secondary" onClick={() => setOpen(true)}>
      <FileText aria-hidden />
      {t('inc.export.action')}
    </Button>
  ) : null;

  const dialog = open && allowed ? <IncomeExportDialog isAdmin={isAdmin} onClose={() => setOpen(false)} /> : null;
  return { exportButton, dialog };
}
