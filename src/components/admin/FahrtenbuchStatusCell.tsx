import { useState } from 'react';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import { useToast } from '../../contexts/ToastContext';
import { useTranslation } from '../../contexts/LanguageContext';
import {
  FAHRTENBUCH_STATUSES, FAHRTENBUCH_STATUS_KEYS,
  type DocumentRequestRow, type FahrtenbuchState, type FahrtenbuchStatus,
} from '../../lib/platformDocumentRequests';
import { setFahrtenbuchStatus } from '../../lib/platformDocumentRequestsClient';
import { EMPTY_CELL, deDateTimeMinute } from '../../lib/platformFormat';
import { NativeSelect } from '../ui';

interface Props {
  row: DocumentRequestRow;
  onChanged: (state: FahrtenbuchState) => void;
}

/**
 * Whether the Fahrtenbuch of a request went out, changed by hand. It records a
 * state and sends nothing. A role without `companies.lifecycle` reads the state
 * and gets no control; the database refuses it regardless.
 */
export default function FahrtenbuchStatusCell({ row, onChanged }: Props) {
  const { platformCan } = useSuperAdmin();
  const { showToast } = useToast();
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const status = row.fahrtenbuch_status;

  if (!status) return <span className="text-xs text-fg-muted">{EMPTY_CELL}</span>;

  const change = async (next: FahrtenbuchStatus) => {
    setBusy(true);
    try {
      onChanged(await setFahrtenbuchStatus(row.id, next));
      showToast('success', t('admin.docRequests.fahrtenbuch.saved'));
    } catch (err: unknown) {
      showToast('error', t('admin.docRequests.fahrtenbuch.failed'), err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1">
      {platformCan('companies.lifecycle') ? (
        <NativeSelect
          aria-label={t('admin.docRequests.col.fahrtenbuch')}
          containerClassName="w-40"
          value={status}
          disabled={busy}
          onChange={event => { void change(event.target.value as FahrtenbuchStatus); }}
        >
          {FAHRTENBUCH_STATUSES.map(value => (
            <option key={value} value={value}>{t(FAHRTENBUCH_STATUS_KEYS[value])}</option>
          ))}
        </NativeSelect>
      ) : (
        <span className="text-xs text-fg-muted">{t(FAHRTENBUCH_STATUS_KEYS[status])}</span>
      )}
      {row.fahrtenbuch_changed_at && (
        <p className="whitespace-nowrap text-xs tabular-nums text-fg-subtle">{deDateTimeMinute(row.fahrtenbuch_changed_at)}</p>
      )}
    </div>
  );
}
