import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Mein Konto names a platform account's own role (panel r2, 03.12.2026).
 *
 * It printed "Super Admin" for every platform account, whatever its
 * platform_staff role. Now the line reads the platform_whoami() role through
 * the panel's own labels (Inhaber, Support, Buchhaltung, Nur Lesen), and
 * "Plattform-Team" until that answer is in or when it is refused. A company
 * account keeps its company role.
 */

const world = vi.hoisted(() => ({
  isSuperAdmin: true,
  profileRole: 'viewer',
  platformRole: null as string | null,
}));

vi.mock('../lib/supabase', () => ({ supabase: { auth: { getUser: async () => ({ data: { user: null }, error: null }) } } }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'u1', email: 'team@example.com' },
    profile: { full_name: 'Beispiel Person', role: world.profileRole, email: 'team@example.com' },
    isSuperAdmin: world.isSuperAdmin,
  }),
}));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ platformAccess: { role: world.platformRole, capabilities: [] } }),
}));
vi.mock('../hooks/usePasskeysEnabled', () => ({ usePasskeysEnabled: () => false }));
vi.mock('../components/auth/OtpChallenge', () => ({ default: () => null }));
vi.mock('../components/account/PasskeyCard', () => ({ default: () => null }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = {
    language: 'de',
    t: (key: never, vars?: never) => translate('de', key, vars),
    tPlural: (keys: { one: never; other: never }, count: number) => translate('de', count === 1 ? keys.one : keys.other, { count } as never),
  };
  return { useTranslation: () => value };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Radix Tabs schedules its presence animation with requestAnimationFrame.
vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
vi.stubGlobal('cancelAnimationFrame', (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));
const { default: AccountPage } = await import('./AccountPage');

beforeEach(() => {
  world.isSuperAdmin = true;
  world.profileRole = 'viewer';
  world.platformRole = null;
});

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(AccountPage)); });
  return tree;
}
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

describe('Mein Konto: the role line', () => {
  it.each([
    ['owner', 'Inhaber'],
    ['support', 'Support'],
    ['billing', 'Buchhaltung'],
    ['read_only', 'Nur Lesen'],
  ])('names the platform role %s as "%s", never "Super Admin"', async (role, label) => {
    world.platformRole = role;
    const text = textOf((await render()).root);
    expect(text).toContain(label);
    expect(text).not.toContain('Super Admin');
  });

  it('says "Plattform-Team" while the platform role is not known', async () => {
    const text = textOf((await render()).root);
    expect(text).toContain('Plattform-Team');
    expect(text).not.toContain('Super Admin');
  });

  it('control: a company account keeps its company role', async () => {
    world.isSuperAdmin = false;
    world.profileRole = 'admin';
    const text = textOf((await render()).root);
    expect(text).toContain('Administrator');
    expect(text).not.toContain('Plattform-Team');
  });
});
