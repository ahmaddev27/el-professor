/**
 * A label map over a stored code covers the column's whole domain.
 *
 * A screen that draws a stored code through a map (`labelKey ? t(labelKey) :
 * status`) falls back to the raw value for a code the map does not name. That
 * fallback is meant for a value the database does not know yet; for a value it
 * already allows, it prints the code in every language. On 01.12.2026 the owner
 * found exactly that in the Fahrtenbuch: every trip of an applied month plan
 * read `planned_reassignment` (the apply writes it on every trip of the run that
 * is not cancelled), because the CHECK has allowed that sixth value since June
 * and the map named five. The same sweep
 * found six more maps with the same gap.
 *
 * So each map is compared here with the domain the database holds, read from
 * the SQL the RLS kit builds its database from, in the kit's order
 * (`scripts/rls-test.mjs`): production's `--schema-only` fixture first, then
 * every migration from `20260908` on in filename order. A migration older than
 * the fixture is already inside it, and reading one would bring back a domain
 * production no longer has (`user_profiles_status_check` names three values in
 * its 20260402 migration and five in the fixture). Within one file the
 * statements count in the order they are written, so a DROP followed by an ADD
 * leaves the ADD's domain. This is `planFeatures.test.ts`'s and
 * `rolePageKeys.test.ts`'s rule (one list held twice moves together), applied
 * to label maps.
 *
 * Not in `noRawCodes.test.ts`, deliberately: that file reads the dictionaries
 * alone and asks whether a German, English or Arabic sentence contains a code.
 * This one reads migrations and screen modules and asks whether a screen has a
 * word for every code. Putting both in one file would make a dictionary test
 * depend on the migration chain and on seven page modules.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { de } from './de';
import { translate } from './index';

// The page modules import the Supabase client, which refuses to be built
// without the stack's URL; the maps are module constants and need no client.
vi.mock('../lib/supabase', () => ({
  supabase: {},
  authRedirect: { type: '', error: '', errorFamily: '', errorCode: '' },
}));

import { STATUS_LABEL_KEYS as TRIP_STATUS_LABEL_KEYS, STATUS_TONE as TRIP_STATUS_TONE } from '../components/FahrtenbuchTripsView';
import { MENU_ROLE_LABEL_KEYS } from '../components/UserMenu';
import { SYSTEM_ROLE_LABEL_KEYS, roleLabel } from '../pages/AccountPage';
import { STATUS_LABEL as OVERVIEW_STATUS_LABEL } from '../pages/OverviewPage';
import { STATUS_OPTIONS as DIRECTORY_STATUS_OPTIONS } from '../pages/PlatformDirectoriesPage';
import { FEATURE_LABEL_KEY } from '../pages/PlatformPlansPage';
import { BILLING_STATUS_BADGE, BILLING_STATUS_LABEL_KEYS } from '../pages/SubscriptionBillingPage';
import { APPROVAL_LOOK, STATUS_CFG as PLATFORM_COMPANY_STATUS, SUBSCRIPTION_LOOK } from '../components/admin/platformCompanyLook';
import { UBER_PULL_OUTCOME_KEYS } from '../lib/uberPullOutcomeLabels';
import { UBER_TRIPS_OUTCOME_KEYS } from '../lib/uberTripsOutcomeLabels';
import { NOTE_TYPE_LABEL_KEYS } from '../utils/noteTypeLabelKeys';
import { INCOME_INVOICE_SPLIT_LABEL_KEYS, INCOME_INVOICE_STATUS_LABEL_KEYS } from '../utils/incomeInvoiceLabelKeys';

const ROOT = new URL('../../', import.meta.url);
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, ROOT)), 'utf8');

/** The kit's epoch: migrations before it are inside the fixture already. */
const MIGRATIONS_AFTER = '20260908';

/** The fixture, then the migrations the kit applies, in the order it applies them. */
const kitSources = (): string[] => {
  const dir = fileURLToPath(new URL('supabase/migrations/', ROOT));
  const migrations = readdirSync(dir)
    .filter(file => file.endsWith('.sql') && file >= MIGRATIONS_AFTER)
    .sort()
    .map(file => readFileSync(dir + file, 'utf8'));
  return [read('tests/fixtures/schema.sql'), ...migrations];
};

/** The text inside the parenthesis that opens at `open`, string literals skipped. */
const balancedFrom = (sql: string, open: number): string => {
  let depth = 0;
  let inString = false;
  for (let i = open; i < sql.length; i += 1) {
    const char = sql[i];
    if (inString) {
      if (char === "'") inString = false;
    } else if (char === "'") {
      inString = true;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return sql.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced CHECK at offset ${open}`);
};

/**
 * The values a named CHECK allows once the kit's sources have run, or null when
 * the last word on it was a DROP. Every quoted token inside the expression is a
 * value: the three shapes in use (`IN ('a','b')`, `= ANY (ARRAY['a'::text])`
 * and `= ANY (ARRAY['a'])`) all quote each value and nothing else.
 */
const checkDomain = (constraint: string, sources: readonly string[] = kitSources()): string[] | null => {
  // Whitespace, not a space: 20261015170000 puts `CHECK` on the next line.
  const statement = new RegExp(
    `DROP\\s+CONSTRAINT\\s+(?:IF\\s+EXISTS\\s+)?${constraint}\\b|CONSTRAINT\\s+${constraint}\\s+CHECK\\s*\\(`, 'g');
  let domain: string[] | null = null;
  for (const sql of sources) {
    for (const match of sql.matchAll(statement)) {
      if (match[0].startsWith('DROP')) {
        domain = null;
        continue;
      }
      const expression = balancedFrom(sql, match.index! + match[0].length - 1);
      domain = [...expression.matchAll(/'([a-z][a-z0-9_]*)'/g)].map(value => value[1]);
    }
  }
  return domain;
};

/** The domain, which must exist and must not be empty: a map cannot pass by a misread. */
const domainOf = (constraint: string): string[] => {
  const domain = checkDomain(constraint);
  if (!domain || domain.length === 0) throw new Error(`${constraint}: no domain found in the kit's sources`);
  return domain;
};

/** The values of `domain` that `keys` does not name, in the domain's order. */
const missingFrom = (keys: Iterable<string>, domain: readonly string[]): string[] => {
  const named = new Set(keys);
  return domain.filter(value => !named.has(value));
};

/** `app_private.plan_feature_keys()` from the newest migration that defines it (planFeatures.test.ts). */
const FEATURE_KEYS_IN_ARRAY = /FUNCTION app_private\.plan_feature_keys\(\)[\s\S]*?RETURN ARRAY\[([\s\S]*?)\];/;
const planFeatureKeys = (): string[] => {
  const defining = kitSources().filter(sql => FEATURE_KEYS_IN_ARRAY.test(sql));
  if (defining.length === 0) throw new Error('no migration defines app_private.plan_feature_keys()');
  const body = defining[defining.length - 1].match(FEATURE_KEYS_IN_ARRAY)!;
  return [...body[1].matchAll(/'([a-z][a-z0-9_]*)'/g)].map(match => match[1]);
};

/**
 * The system roles: the rows with no company and `is_system`. They are data,
 * not a CHECK, so the fixture carries none; the kit seeds three in
 * `tests/rls/roles-seed.sql` and migration 20261025130000 creates `viewer`.
 * `user_profiles.role` copies `roles.name`, so a company's own role is open
 * text and is shown by its name; only these four have a word of their own.
 */
const systemRoleNames = (): string[] => {
  const seeded = [...read('tests/rls/roles-seed.sql').matchAll(/\('[0-9a-f-]+',\s*'([a-z_]+)',\s*'[^']*',\s*NULL,\s*true\)/g)];
  const created = kitSources().flatMap(sql => [
    ...sql.matchAll(/INSERT INTO public\.roles \(id, name, description, is_system, company_id\)\s*SELECT '[0-9a-f-]+'::uuid, '([a-z_]+)', '[^']*', true, NULL/g),
  ]);
  return [...seeded, ...created].map(match => match[1]);
};

describe('the domain reader', () => {
  it('reads the fixture: user_profiles.status has five values there, three in its 20260402 migration', () => {
    expect(domainOf('user_profiles_status_check')).toEqual(['active', 'inactive', 'pending_invite', 'suspended', 'deactivated']);
  });

  it('lets a later migration replace the fixture: companies.status lost trial on 15.10.2026', () => {
    expect(domainOf('companies_status_check')).toEqual(['active', 'suspended', 'inactive', 'archived', 'deleted']);
  });

  it('honours a DROP and reads the ADD that follows it in the same file', () => {
    const sources = [
      "CONSTRAINT x_check CHECK ((s = ANY (ARRAY['a'::text, 'b'::text])))",
      "ALTER TABLE t DROP CONSTRAINT IF EXISTS x_check;\nALTER TABLE t ADD CONSTRAINT x_check\n  CHECK (s IN ('a', 'b', 'c'));",
    ];
    expect(checkDomain('x_check', sources)).toEqual(['a', 'b', 'c']);
    expect(checkDomain('x_check', [...sources, 'ALTER TABLE t DROP CONSTRAINT x_check;'])).toBeNull();
  });

  it('finds the four system roles, viewer included, which only a migration creates', () => {
    expect(systemRoleNames().sort()).toEqual(['admin', 'editor', 'supervisor', 'viewer']);
  });

  it('control: a map without one of the domain\'s values is reported missing', () => {
    const domain = domainOf('fahrtenbuch_trips_plausibility_status_check');
    const copy: Record<string, string> = { ...TRIP_STATUS_LABEL_KEYS };
    delete copy.planned_reassignment;
    expect(missingFrom(Object.keys(copy), domain)).toEqual(['planned_reassignment']);
  });
});

describe('every stored code has a word', () => {
  it('Fahrtenbuch trips: plausibility_status, label and tone', () => {
    const domain = domainOf('fahrtenbuch_trips_plausibility_status_check');
    expect(domain).toContain('planned_reassignment');
    expect(missingFrom(Object.keys(TRIP_STATUS_LABEL_KEYS), domain)).toEqual([]);
    expect(missingFrom(Object.keys(TRIP_STATUS_TONE), domain)).toEqual([]);
  });

  it('control: the trips tone map without a value is caught', () => {
    const copy: Record<string, string> = { ...TRIP_STATUS_TONE };
    delete copy.overlap;
    expect(missingFrom(Object.keys(copy), domainOf('fahrtenbuch_trips_plausibility_status_check'))).toEqual(['overlap']);
  });

  it('subscription billing: invoice and subscription status, label and badge', () => {
    const domain = [
      ...domainOf('subscription_invoices_status_check'),
      ...domainOf('company_subscriptions_status_check'),
    ];
    expect(missingFrom(Object.keys(BILLING_STATUS_LABEL_KEYS), domain)).toEqual([]);
    expect(Object.keys(BILLING_STATUS_BADGE).sort()).toEqual(Object.keys(BILLING_STATUS_LABEL_KEYS).sort());
  });

  it('control: the billing map without paused is caught', () => {
    const copy: Record<string, string> = { ...BILLING_STATUS_LABEL_KEYS };
    delete copy.paused;
    expect(missingFrom(Object.keys(copy), domainOf('company_subscriptions_status_check'))).toEqual(['paused']);
  });

  it('platform directories: vehicles, drivers and users status', () => {
    const values = (tab: keyof typeof DIRECTORY_STATUS_OPTIONS) => DIRECTORY_STATUS_OPTIONS[tab].map(option => option.value);
    expect(missingFrom(values('vehicles'), domainOf('cars_status_check'))).toEqual([]);
    expect(missingFrom(values('drivers'), domainOf('drivers_status_check'))).toEqual([]);
    expect(missingFrom(values('users'), domainOf('user_profiles_status_check'))).toEqual([]);
  });

  it('control: the users list without deactivated is caught', () => {
    const copy = DIRECTORY_STATUS_OPTIONS.users.filter(option => option.value !== 'deactivated').map(option => option.value);
    expect(missingFrom(copy, domainOf('user_profiles_status_check'))).toEqual(['deactivated']);
  });

  it('platform plans: every feature key the database knows', () => {
    const domain = planFeatureKeys();
    expect(domain.length).toBeGreaterThan(0);
    expect(missingFrom(FEATURE_LABEL_KEY.keys(), domain)).toEqual([]);
  });

  it('control: the feature map without stundennachweis is caught', () => {
    const copy = new Map(FEATURE_LABEL_KEY);
    copy.delete('stundennachweis');
    expect(missingFrom(copy.keys(), planFeatureKeys())).toEqual(['stundennachweis']);
  });

  it('overview: the company status companies.status passes through', () => {
    expect(missingFrom(Object.keys(OVERVIEW_STATUS_LABEL), domainOf('companies_status_check'))).toEqual([]);
  });

  it('control: the overview map without archived is caught', () => {
    const copy: Record<string, string> = { ...OVERVIEW_STATUS_LABEL };
    delete copy.archived;
    expect(missingFrom(Object.keys(copy), domainOf('companies_status_check'))).toEqual(['archived']);
  });

  // The platform's company page (panel r1, 02.12.2026) badges the three
  // company columns the list reads; the approval and subscription maps are
  // new with it.
  it('platform company page: companies.status, approval_status and subscription_status', () => {
    expect(missingFrom(Object.keys(PLATFORM_COMPANY_STATUS), domainOf('companies_status_check'))).toEqual([]);
    expect(missingFrom(Object.keys(APPROVAL_LOOK), domainOf('companies_approval_status_check'))).toEqual([]);
    expect(missingFrom(Object.keys(SUBSCRIPTION_LOOK), domainOf('companies_subscription_status_check'))).toEqual([]);
  });

  it('the approval and subscription domains are the ones 20260919150000 narrowed', () => {
    expect(domainOf('companies_approval_status_check')).toEqual(['pending', 'approved', 'rejected']);
    expect(domainOf('companies_subscription_status_check')).toEqual(['inactive', 'active', 'expired']);
  });

  it('control: the approval map without rejected, and the subscription map without expired, are caught', () => {
    const approval: Record<string, unknown> = { ...APPROVAL_LOOK };
    delete approval.rejected;
    expect(missingFrom(Object.keys(approval), domainOf('companies_approval_status_check'))).toEqual(['rejected']);
    const subscription: Record<string, unknown> = { ...SUBSCRIPTION_LOOK };
    delete subscription.expired;
    expect(missingFrom(Object.keys(subscription), domainOf('companies_subscription_status_check'))).toEqual(['expired']);
  });

  it('Mein Konto and the user menu: every system role', () => {
    const domain = systemRoleNames();
    expect(missingFrom(Object.keys(SYSTEM_ROLE_LABEL_KEYS), domain)).toEqual([]);
    expect(missingFrom(Object.keys(MENU_ROLE_LABEL_KEYS), domain)).toEqual([]);
  });

  it('control: the menu map without viewer is caught', () => {
    const copy: Record<string, string> = { ...MENU_ROLE_LABEL_KEYS };
    delete copy.viewer;
    expect(missingFrom(Object.keys(copy), systemRoleNames())).toEqual(['viewer']);
  });

  // The company's pull card on Einstellungen and, since panel phase 2, the
  // platform's "Reidey & Uber" card both name a run's outcome through it.
  it('Uber pull runs: every outcome a run may end in', () => {
    expect(missingFrom(Object.keys(UBER_PULL_OUTCOME_KEYS), domainOf('uber_pull_runs_outcome_check'))).toEqual([]);
  });

  it('control: the outcome map without imported_with_gap is caught', () => {
    const copy: Record<string, string> = { ...UBER_PULL_OUTCOME_KEYS };
    delete copy.imported_with_gap;
    expect(missingFrom(Object.keys(copy), domainOf('uber_pull_runs_outcome_check'))).toEqual(['imported_with_gap']);
  });

  // The trips pull's own outcome list (20261209100000), a sibling table of the earnings runs.
  it('Uber trips pull runs: every outcome a run may end in', () => {
    expect(missingFrom(Object.keys(UBER_TRIPS_OUTCOME_KEYS), domainOf('uber_trip_pull_runs_outcome_check'))).toEqual([]);
  });

  it('control: the trips outcome map without partner_not_ready is caught', () => {
    const copy: Record<string, string> = { ...UBER_TRIPS_OUTCOME_KEYS };
    delete copy.partner_not_ready;
    expect(missingFrom(Object.keys(copy), domainOf('uber_trip_pull_runs_outcome_check'))).toEqual(['partner_not_ready']);
  });

  it('control: the trips outcome map without unknown_status is caught', () => {
    const copy: Record<string, string> = { ...UBER_TRIPS_OUTCOME_KEYS };
    delete copy.unknown_status;
    expect(missingFrom(Object.keys(copy), domainOf('uber_trip_pull_runs_outcome_check'))).toEqual(['unknown_status']);
  });

  // One map since 06.12.2026: the Notes page's type list and the Fahrtenbuch's
  // "Geschützt: <type>" badge both read it, so the two cannot name a type apart.
  it('driver notes: every note type', () => {
    expect(domainOf('driver_notes_note_type_known')).toContain('kontrolle');
    expect(missingFrom(Object.keys(NOTE_TYPE_LABEL_KEYS), domainOf('driver_notes_note_type_known'))).toEqual([]);
  });

  it('control: the note type map without wait is caught', () => {
    const copy: Record<string, string> = { ...NOTE_TYPE_LABEL_KEYS };
    delete copy.wait;
    expect(missingFrom(Object.keys(copy), domainOf('driver_notes_note_type_known'))).toEqual(['wait']);
  });
});

describe('Umsatzrechnungen', () => {
  it('names every status and split mode the database holds', () => {
    expect(missingFrom(Object.keys(INCOME_INVOICE_STATUS_LABEL_KEYS), domainOf('income_invoices_status_check'))).toEqual([]);
    expect(missingFrom(Object.keys(INCOME_INVOICE_SPLIT_LABEL_KEYS), domainOf('income_invoice_documents_split_mode_check'))).toEqual([]);
  });

  it('control: the status map without cancelled is caught', () => {
    const copy: Record<string, string> = { ...INCOME_INVOICE_STATUS_LABEL_KEYS };
    delete copy.cancelled;
    expect(missingFrom(Object.keys(copy), domainOf('income_invoices_status_check'))).toEqual(['cancelled']);
  });
});

describe('open text keeps its own name', () => {
  // `user_profiles.role` copies `roles.name`, and a company names its own roles.
  // Until 01.12.2026 Mein Konto spliced the role into a key and printed the key.
  it('Mein Konto: a system role in words, a company role by its name, in every language', () => {
    for (const language of ['de', 'en', 'ar'] as const) {
      const t = (key: Parameters<typeof translate>[1]) => translate(language, key);
      expect(roleLabel(t, 'editor')).toBe(translate(language, 'account.role.editor'));
      expect(roleLabel(t, 'Disponent')).toBe('Disponent');
    }
  });
});

describe('every word is in the German dictionary', () => {
  const keys = [
    ...Object.values(TRIP_STATUS_LABEL_KEYS),
    ...Object.values(BILLING_STATUS_LABEL_KEYS),
    ...Object.values(DIRECTORY_STATUS_OPTIONS).flat().map(option => option.labelKey),
    ...FEATURE_LABEL_KEY.values(),
    ...Object.values(OVERVIEW_STATUS_LABEL),
    ...Object.values(SYSTEM_ROLE_LABEL_KEYS),
    ...Object.values(MENU_ROLE_LABEL_KEYS),
    ...Object.values(UBER_PULL_OUTCOME_KEYS),
    ...Object.values(UBER_TRIPS_OUTCOME_KEYS),
  ];

  it('names no key de.ts lacks', () => {
    expect(keys.filter(key => !(key in de))).toEqual([]);
  });
});
