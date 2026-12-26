import type { ReactNode } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '../ui';

interface PeriodExportDialogProps {
  title: string;
  description: string;
  onClose: () => void;
  children: ReactNode;
  /** Buttons before "Schließen", at the end of the footer. */
  actions?: ReactNode;
}

/**
 * The frame of both period exports. A Dialog, not ConfirmDialog: it stays open
 * while it reads and shows why a read failed. Closing is always possible: nothing is
 * written here, and a file already on its way still arrives.
 */
export default function PeriodExportDialog(
  { title, description, onClose, children, actions }: PeriodExportDialogProps,
) {
  const { t } = useTranslation();
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-3">{children}</div>
        <DialogFooter>
          {actions}
          <Button variant="secondary" onClick={onClose}>{t('common.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
