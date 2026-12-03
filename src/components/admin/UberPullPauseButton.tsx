/**
 * Pause or resume one company's nightly Uber pull (panel phase 2, PR 2).
 *
 * Drawn only for a role that holds `companies.lifecycle` (owner and support);
 * for any other role nothing is rendered, never a disabled button. The write is
 * `platform_uber_pull_set_paused`, and it runs inside an audited support
 * session on that company: `useCompanyWriteSession` reuses one that is open,
 * otherwise opens one with a fixed reason for this step and closes it again. A
 * view context, or a context on another company, is refused with a toast and
 * writes nothing.
 *
 * The pull's schedule table carries the context trigger pair, so the write is
 * recorded twice on purpose: once as the support-session write row and once as
 * the RPC's own audit row, which also stores the reason typed here.
 */
import { useState } from 'react';
import { PauseCircle, PlayCircle, RefreshCw } from 'lucide-react';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import { useToast } from '../../contexts/ToastContext';
import { useTranslation } from '../../contexts/LanguageContext';
import { useCompanyWriteSession } from '../../hooks/useCompanyWriteSession';
import { callPlatformRpc } from '../../lib/platformRpc';
import {
  Alert, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input,
} from '../ui';

const MAX_REASON_LENGTH = 500;

interface Props {
  companyId: string;
  paused: boolean;
  onChanged: () => void;
}

export default function UberPullPauseButton({ companyId, paused, onChanged }: Props) {
  const { platformCan } = useSuperAdmin();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  if (!platformCan('companies.lifecycle')) return null;

  const Icon = paused ? PlayCircle : PauseCircle;
  return (
    <>
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <Icon aria-hidden className="size-4" />
        {t(paused ? 'admin.ops.pause.resume' : 'admin.ops.pause.pause')}
      </Button>
      {open && (
        <PauseDialog companyId={companyId} paused={paused} onClose={() => setOpen(false)} onChanged={onChanged} />
      )}
    </>
  );
}

function PauseDialog({ companyId, paused, onClose, onChanged }: Props & { onClose: () => void }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const runInSession = useCompanyWriteSession();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const trimmed = reason.trim();
  const canConfirm = trimmed.length > 0 && trimmed.length <= MAX_REASON_LENGTH;

  const handleConfirm = async () => {
    if (!canConfirm || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const done = await runInSession(companyId, 'uberPullPause', () => callPlatformRpc('platform_uber_pull_set_paused', {
        p_company_id: companyId,
        p_paused: !paused,
        p_reason: trimmed,
      }));
      // undefined: the session flow refused and its toast is already on screen.
      if (done === undefined) { onClose(); return; }
      showToast('success', t(paused ? 'admin.ops.pause.resumed' : 'admin.ops.pause.paused'));
      onClose();
      onChanged();
    } catch (err: unknown) {
      setFailure((err instanceof Error && err.message) || t('common.error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}>
      <DialogContent className="max-w-md" onInteractOutside={event => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t(paused ? 'admin.ops.pause.resumeTitle' : 'admin.ops.pause.pauseTitle')}</DialogTitle>
          <DialogDescription className="text-sm leading-relaxed text-fg-muted">
            {t(paused ? 'admin.ops.pause.resumeDescription' : 'admin.ops.pause.pauseDescription')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <Field label={t('admin.ops.pause.reasonLabel')} hint={t('admin.ops.pause.reasonHint')} required>
            <Input
              value={reason}
              onChange={e => setReason(e.target.value)}
              maxLength={MAX_REASON_LENGTH}
              autoFocus
            />
          </Field>
          {failure && <Alert tone="critical" title={t('admin.ops.pause.failedTitle')}>{failure}</Alert>}
        </div>

        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
          <Button onClick={() => { void handleConfirm(); }} disabled={!canConfirm || busy}>
            {busy && <RefreshCw size={13} className="motion-safe:animate-spin" />}
            {t(paused ? 'admin.ops.pause.confirmResume' : 'admin.ops.pause.confirmPause')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
