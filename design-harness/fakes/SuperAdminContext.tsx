/**
 * Stands in for SuperAdminContext's hook: a company user in its own company,
 * with no platform access and no open context.
 *
 * The `view` and `billing` roles are a platform account with a read-only view
 * context open on the invented company, as `platform_whoami()` would report
 * it. `read_only` holds business.read, so the database answers it the
 * company's rows, the cash ledger included; `billing` holds no business.read,
 * so the seam `platformReadsCompanyData` is false and the ledger is out of
 * scope. (The harness store applies no RLS: it hands both roles the same rows,
 * and only the screen's own guards differ.)
 */
import { PREVIEW_COMPANY } from '../../src/design-preview/sampleData';
import { HARNESS_COMPANY_ID, isPlatformReader, scenario } from '../scenario';

export * from '../../src/contexts/SuperAdminContext';

const companyScope = isPlatformReader
  ? {
      companyId: HARNESS_COMPANY_ID,
      ownCompanyId: null,
      kind: 'view',
      companyName: PREVIEW_COMPANY,
      readOnly: true,
      isPlatformSession: true,
    }
  : {
      companyId: HARNESS_COMPANY_ID,
      ownCompanyId: HARNESS_COMPANY_ID,
      kind: 'own',
      companyName: null,
      readOnly: false,
      isPlatformSession: false,
    };

/** Design remake R4: the platform panel, as an `owner` holding every capability (r4/fixtures.ts answers its data). */
const isPlatformOwner = (new URLSearchParams(window.location.search).get('screen') ?? '').startsWith('r4-');
const OWNER_CAPABILITIES = [
  'companies.read', 'business.read', 'support.session', 'company_users.manage', 'companies.lifecycle',
  'companies.hard_delete', 'billing.manage', 'pricing.manage', 'codes.manage', 'settings.read',
  'settings.manage', 'metrics.read', 'audit.read', 'staff.manage',
];

/**
 * Panel phase 2: `?panelRole=billing` signs the same r4 screens in as a
 * `billing` account (the capability matrix's row, no business.read), so the
 * shots show what that role is not shown. Absent, every r4 screen is the owner's.
 */
const panelRole = isPlatformOwner && new URLSearchParams(window.location.search).get('panelRole') === 'billing' ? 'billing' : 'owner';
const BILLING_CAPABILITIES = [
  'companies.read', 'billing.manage', 'pricing.manage', 'codes.manage', 'settings.read', 'metrics.read', 'audit.read',
];

const capabilities = isPlatformOwner ? (panelRole === 'billing' ? BILLING_CAPABILITIES : OWNER_CAPABILITIES) : scenario.role === 'billing'
  ? ['companies.read', 'billing.manage', 'settings.read']
  : ['companies.read', 'business.read', 'audit.read', 'settings.read'];

const platformAccess = isPlatformOwner
  ? { role: panelRole, capabilities, companyContext: null }
  : isPlatformReader
  ? {
      role: scenario.role === 'billing' ? 'billing' : 'read_only',
      capabilities,
      companyContext: {
        companyId: HARNESS_COMPANY_ID,
        companyName: PREVIEW_COMPANY,
        mode: 'view',
        expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
        secondsRemaining: 45 * 60,
        expiresAtMs: Date.now() + 45 * 60_000,
      },
    }
  : null;

const value = {
  activeCompanyId: isPlatformReader ? HARNESS_COMPANY_ID : null,
  activeCompany: isPlatformReader ? { id: HARNESS_COMPANY_ID, name: PREVIEW_COMPANY } : null,
  isViewingAsCompany: isPlatformReader,
  exitCompany: () => undefined,
  openCompany: async () => ({ ok: false }),
  closeCompany: async () => undefined,
  companyContext: platformAccess?.companyContext ?? null,
  companyScope,
  effectiveCompanyId: HARNESS_COMPANY_ID,
  platformAccess,
  platformAccessStatus: isPlatformReader || isPlatformOwner ? 'ready' : 'idle',
  isPlatformStaff: isPlatformReader || isPlatformOwner,
  platformCan: (capability: string) => capabilities.includes(capability) && (isPlatformReader || isPlatformOwner),
  platformReadsCompanyData: scenario.role === 'view',
  ownCompanyReadable: true,
  reloadPlatformAccess: () => undefined,
};

export const useSuperAdmin = () => value;
