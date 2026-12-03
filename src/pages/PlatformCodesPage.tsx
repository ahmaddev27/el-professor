import { useState } from 'react';
import { Gift, KeyRound, RefreshCw, ShieldAlert, Tag } from 'lucide-react';
import DiscountCodesManagement from '../components/DiscountCodesManagement';
import ReferralCodesManagement from '../components/ReferralCodesManagement';
import ActivationCodesManagement from '../components/ActivationCodesManagement';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import { usePlatformCompanies } from '../hooks/usePlatformCompanies';
import { Alert, EmptyState, PageHeader, Tabs, TabsList, TabsTrigger } from '../components/ui';

/*
  The codes, one page of their own (panel r1, 02.12.2026). Until then they were
  three tabs of the panel's home, which is why nobody found them from the
  navigation. The three managers are mounted exactly as the home mounted them:
  the same props, the same company list read the same way (usePlatformCompanies,
  without the counts, which nothing here shows), and only the tab in front is
  mounted, so each one reads its codes when it is opened, as before.

  Every RPC behind them asks codes.manage (owner, billing); the page asks the
  same capability before it reads anything, and the database checks again.
*/

type CodeSection = 'activation' | 'discounts' | 'referrals';

export default function PlatformCodesPage() {
  const { platformCan } = useSuperAdmin();
  const { t } = useTranslation();

  if (!platformCan('codes.manage')) {
    return (
      <div className="font-ui">
        <EmptyState
          icon={ShieldAlert}
          className="h-64"
          title={t('admin.codes.noAccess')}
          description={t('admin.codes.noAccessBody')}
        />
      </div>
    );
  }
  return <CodesTabs />;
}

function CodesTabs() {
  const { t } = useTranslation();
  const { companies, companiesKnown, loading } = usePlatformCompanies({ readCountsOnOpen: false });
  const [activeSection, setActiveSection] = useState<CodeSection>('activation');

  const tabs: { id: CodeSection; label: string; icon: typeof KeyRound }[] = [
    { id: 'activation', label: t('sa.dash.tab.activation'), icon: KeyRound },
    { id: 'discounts',  label: t('sa.dash.tab.discounts'),  icon: Tag },
    { id: 'referrals',  label: t('sa.dash.tab.referrals'),  icon: Gift },
  ];

  return (
    <div className="space-y-6 pb-10 font-ui">
      <PageHeader title={t('admin.codes.title')} description={t('admin.codes.subtitle')} />

      {/* The activation codes name a company and the referral figures are
          counted over the company list; when that list was not read, nothing
          counted over it is a fact, as on the home before. */}
      {!loading && !companiesKnown && (
        <Alert tone="caution" title={t('admin.read.failedTitle')}>
          {t('admin.read.failed')}
        </Alert>
      )}

      <Tabs value={activeSection} onValueChange={value => setActiveSection(value as CodeSection)}>
        <TabsList variant="segmented" className="h-auto flex-wrap">
          {tabs.map(tab => (
            <TabsTrigger key={tab.id} value={tab.id} className="h-9 gap-2 px-4 [@media(pointer:coarse)]:h-11">
              <tab.icon aria-hidden size={14} />
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {loading ? (
        <div className="flex h-48 items-center justify-center">
          <RefreshCw aria-hidden size={22} className="text-fg-subtle motion-safe:animate-spin" />
        </div>
      ) : (
        <>
          {activeSection === 'activation' && <ActivationCodesManagement companies={companies} />}
          {activeSection === 'discounts' && <DiscountCodesManagement />}
          {activeSection === 'referrals' && <ReferralCodesManagement companies={companies} companiesKnown={companiesKnown} />}
        </>
      )}
    </div>
  );
}
