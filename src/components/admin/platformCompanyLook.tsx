import React from 'react';
import { CheckCircle, PauseCircle, XCircle } from 'lucide-react';
import { Badge } from '../ui';
import { useTranslation } from '../../contexts/LanguageContext';
import type { CompanyStatus } from '../../contexts/AuthContext';
import type { TranslationKey } from '../../i18n';
import type { Plan } from '../../hooks/usePlatformCompanies';

/*
  The panel's words and tones for a company's status and plan, moved unchanged
  out of the home (panel r1, 02.12.2026) because the home, Freigaben and the
  company page now all draw them.
*/

/*
  A plan's word (panel r2). None of the components drawing it reads the plan
  catalogue (public.plans), so the word comes from the dictionaries, through the
  three keys the settings page and the announcements editor already use
  (`admin.settings.plan.*`) rather than three new ones with the same text. A
  plan the build does not know reads as its stored code.
*/
const PLAN_LABEL_KEYS: Record<Plan, TranslationKey> = {
  basic:    'admin.settings.plan.basic',
  advanced: 'admin.settings.plan.advanced',
  premium:  'admin.settings.plan.premium',
};
function planLabel(t: (key: TranslationKey) => string, plan: string): string {
  const key = PLAN_LABEL_KEYS[plan as Plan];
  return key ? t(key) : plan;
}

// The untranslated tier names. Kept only for the home's figures strip
// (SuperAdminDashboard.tsx, panel phase 2's file this release); everything else
// draws `planLabel`.
const PLAN_LABEL: Record<Plan, string> = { basic: 'Basic', advanced: 'Advanced', premium: 'Premium' };

// Object keys are the values stored in `companies.status`, which drive RLS and
// the approval gates in App.tsx — never translate the key or a comparison, only
// the label. `label` holds a TranslationKey because this map is module-level
// and t() is a hook value; CompaniesPage.tsx resolves the same key set.
const STATUS_CFG: Record<CompanyStatus, { label: TranslationKey; tone: 'positive' | 'critical' | 'neutral'; Icon: React.ElementType }> = {
  active:    { label: 'sa.status.active',    tone: 'positive', Icon: CheckCircle },
  suspended: { label: 'sa.status.suspended', tone: 'critical', Icon: PauseCircle },
  inactive:  { label: 'sa.status.inactive',  tone: 'neutral',  Icon: XCircle },
  archived:  { label: 'sa.status.archived',  tone: 'neutral',  Icon: XCircle },
  deleted:   { label: 'sa.status.deleted',   tone: 'critical', Icon: XCircle },
};

// ── Presentation helpers ──────────────────────────────────────────────────────
// Plan tiers are a status, not a series: basic is info, advanced caution,
// premium positive. Every class is written out so Tailwind finds it.

const PLAN_TONE: Record<Plan, 'info' | 'caution' | 'positive'> = {
  basic: 'info',
  advanced: 'caution',
  premium: 'positive',
};
const PLAN_SELECT_CLASS: Record<Plan, string> = {
  basic: 'bg-info-soft text-info',
  advanced: 'bg-caution-soft text-caution',
  premium: 'bg-positive-soft text-positive',
};
const STATUS_SELECT_CLASS = {
  positive: 'bg-positive-soft text-positive',
  critical: 'bg-critical-soft text-critical',
  neutral: 'bg-neutral-soft text-neutral',
} as const;

function StatusBadge({ status }: { status: CompanyStatus }) {
  const { t } = useTranslation();
  const cfg = STATUS_CFG[status] || STATUS_CFG.inactive;
  const Icon = cfg.Icon;
  return (
    <Badge tone={cfg.tone}>
      <Icon aria-hidden />{t(cfg.label)}
    </Badge>
  );
}

function PlanBadge({ plan }: { plan: Plan }) {
  const { t } = useTranslation();
  return <Badge tone={PLAN_TONE[plan] ?? 'neutral'}>{planLabel(t, plan)}</Badge>;
}

/*
  `companies.approval_status` and `companies.subscription_status`, each over its
  whole CHECK domain (storedCodeLabels.test.ts compares them with the database).
  The home and the company page draw both; until panel r1 the approval words
  lived inline in the Freigaben table and the subscription state was not shown.
*/
const APPROVAL_LOOK: Record<string, { label: TranslationKey; tone: 'positive' | 'caution' | 'critical' }> = {
  pending:  { label: 'sa.dash.approval.pending',  tone: 'caution' },
  approved: { label: 'sa.dash.approval.approved', tone: 'positive' },
  rejected: { label: 'sa.dash.approval.rejected', tone: 'critical' },
};
const SUBSCRIPTION_LOOK: Record<string, { label: TranslationKey; tone: 'positive' | 'critical' | 'neutral' }> = {
  active:   { label: 'bill.subStatus.active',   tone: 'positive' },
  expired:  { label: 'bill.subStatus.expired',  tone: 'critical' },
  inactive: { label: 'bill.subStatus.inactive', tone: 'neutral' },
};

/** A stored code through one of the maps above; a value the database does not know yet reads as itself. */
function CodeBadge({ look, value }: { look: Record<string, { label: TranslationKey; tone: 'positive' | 'caution' | 'critical' | 'neutral' }>; value: string | null | undefined }) {
  const { t } = useTranslation();
  if (!value) return <Badge tone="neutral">–</Badge>;
  const entry = look[value];
  return <Badge tone={entry?.tone ?? 'neutral'}>{entry ? t(entry.label) : value}</Badge>;
}

/** A company's name as a link to its page (panel r1): quiet until hovered or focused. */
const COMPANY_LINK_CLASS = 'rounded-chip underline-offset-2 hover:text-brand-text hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

export {
  APPROVAL_LOOK, COMPANY_LINK_CLASS, PLAN_LABEL, PLAN_LABEL_KEYS, STATUS_CFG, PLAN_TONE, PLAN_SELECT_CLASS, STATUS_SELECT_CLASS,
  SUBSCRIPTION_LOOK, CodeBadge, StatusBadge, PlanBadge, planLabel,
};
