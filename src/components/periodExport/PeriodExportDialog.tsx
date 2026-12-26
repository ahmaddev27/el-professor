import type { ReactNode } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '../ui';

interface PeriodExportDialogProps {
  title: string;
  description: string;
  /** A read or a download is under way: no close button, no Escape, no outside click. */
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
  /** Buttons before "Schließen", at the end of the footer. */
  actions?: ReactNode;
}

/**
 * The frame of both period exports. A Dialog, not ConfirmDialog: it stays open
 * while it reads and shows why a read failed.
 */
export default function PeriodExportDialog(
  { title, description, busy = false, onClose, children, actions }: PeriodExportDialogProps,
) {
  const { t } = useTranslation();
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent
        className="max-w-4xl"
        hideClose={busy}
        onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
        onInteractOutside={event => { if (busy) event.preventDefault(); }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-3">{children}</div>
        <DialogFooter>
          {actions}
          <Button variant="secondary" onClick={onClose} disabled={busy}>{t('common.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
