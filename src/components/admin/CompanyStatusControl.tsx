import { useState } from 'react';
import { useToast } from '../../contexts/ToastContext';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import { useTranslation } from '../../contexts/LanguageContext';
import { callPlatformRpc } from '../../lib/platformRpc';
import type { CompanyStatus } from '../../contexts/AuthContext';
import type { CompanyRow } from '../../hooks/usePlatformCompanies';
import { STATUS_CFG, STATUS_SELECT_CLASS, StatusBadge } from './platformCompanyLook';
import { ConfirmDialog, NativeSelect } from '../ui';

/*
  The company's status, set from the company page's Aktionen tab (panel r1,
  02.12.2026). Until then it was the Status column of the companies table on
  the panel's home; the handler, the confirmation and the select's behaviour
  moved here unchanged. `load` is the page's reload, so the handler still reads
  `load(true)` as it did.
*/

export default function CompanyStatusControl({ company: c, load }: { company: CompanyRow; load: (silent?: boolean) => void }) {
  const { platformCan } = useSuperAdmin();
  const canLifecycle = platformCan('companies.lifecycle');
  const { showToast } = useToast();
  const { t } = useTranslation();
  const [statusConfirm, setStatusConfirm] = useState<{ company: CompanyRow; status: CompanyStatus } | null>(null);

  const handleStatusChange = async (company: CompanyRow, status: CompanyStatus) => {
    try {
      await callPlatformRpc('platform_company_set_status', { p_company_id: company.id, p_status: status });
      const statusKey = STATUS_CFG[status]?.label;
      showToast('success', t('common.transition', { from: company.name, to: statusKey ? t(statusKey) : status }));
      load(true);
    } catch (err: any) {
      showToast('error', err.message || t('common.error'));
    }
  };

  // ── Presentation (panel r1) ──
  return (
    <>
      {(c.status === 'archived' || c.status === 'deleted') ? (
        <StatusBadge status={c.status} />
      ) : (
        <NativeSelect
          value={c.status}
          disabled={!canLifecycle}
          onChange={e => setStatusConfirm({ company: c, status: e.target.value as CompanyStatus })}
          containerClassName="w-full max-w-56"
          className={`text-sm font-semibold ${STATUS_SELECT_CLASS[STATUS_CFG[c.status]?.tone ?? 'neutral']}`}
          title={t('sa.dash.changeStatus')}
          aria-label={t('sa.dash.changeStatus')}
        >
          {/* `value` is the stored companies.status — only the label is translated. */}
          <option value="active">{t('sa.status.active')}</option>
          <option value="suspended">{t('sa.status.suspended')}</option>
          <option value="inactive">{t('sa.status.inactive')}</option>
        </NativeSelect>
      )}

      {/* Confirmations for the two one-click state changes of this screen. */}
      <ConfirmDialog
        open={statusConfirm !== null}
        onClose={() => setStatusConfirm(null)}
        onConfirm={() => { if (statusConfirm) void handleStatusChange(statusConfirm.company, statusConfirm.status); }}
        title={t('sa.dash.statusConfirm.title')}
        description={statusConfirm ? t('sa.dash.statusConfirm.description', {
          name: statusConfirm.company.name,
          from: STATUS_CFG[statusConfirm.company.status]?.label ? t(STATUS_CFG[statusConfirm.company.status].label) : statusConfirm.company.status,
          to: STATUS_CFG[statusConfirm.status]?.label ? t(STATUS_CFG[statusConfirm.status].label) : statusConfirm.status,
        }) : ''}
        confirmLabel={t('sa.dash.statusConfirm.confirm')}
      />
    </>
  );
}
