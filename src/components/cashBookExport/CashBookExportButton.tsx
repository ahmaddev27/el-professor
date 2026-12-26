import { useState } from 'react';
import { FileText } from 'lucide-react';
import { useTranslation } from '../../contexts/LanguageContext';
import { Button } from '../ui';
import CashBookExportDialog from './CashBookExportDialog';

interface Props {
  companyId: string | null;
  /** The page's own scope: without the payouts the document's balance would be wrong. */
  ledgerInScope: boolean;
}

/** First action of the Kassenbuch header. Off, with the page's own sentence as reason, while payouts are out of scope. */
export default function CashBookExportButton({ companyId, ledgerInScope }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const off = !ledgerInScope || !companyId;
  return (
    <>
      <Button
        variant="secondary"
        onClick={() => setOpen(true)}
        disabled={off}
        title={!ledgerInScope ? t('bargeld.ledgerUnavailable') : undefined}
      >
        <FileText aria-hidden />
        {t('cashBook.export.button')}
      </Button>
      {open && companyId ? <CashBookExportDialog companyId={companyId} ledgerInScope={ledgerInScope} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
