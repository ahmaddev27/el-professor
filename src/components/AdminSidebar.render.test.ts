import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformCapability } from '../lib/platformAccess';

/**
 * The panel's navigation in four groups (panel r1, 02.12.2026): Kunden, Geld,
 * Betrieb, Plattform, each under a heading, the home first and ungrouped. A
 * role sees only the entries its capabilities reach, and a group none of whose
 * entries it reaches disappears with its heading. The list stays flat for the
 * topbar's crumb, which this file checks against the new routes.
 */

// The four roles as app_private.platform_capability_matrix() answers them
// since 15.10.2026 (tests/rls/platform-authority.sql restates it). A fixture
// for this test only: the browser never decides who holds what.
const ROLE_CAPABILITIES: Record<string, readonly PlatformCapability[]> = {
  owner: [
    'companies.read', 'business.read', 'support.session', 'company_users.manage', 'companies.lifecycle',
    'companies.hard_delete', 'billing.manage', 'pricing.manage', 'codes.manage', 'settings.read',
    'settings.manage', 'metrics.read', 'audit.read', 'staff.manage',
  ],
  support: ['companies.read', 'business.read', 'support.session', 'company_users.manage', 'companies.lifecycle', 'audit.read'],
  billing: ['companies.read', 'billing.manage', 'pricing.manage', 'codes.manage', 'settings.read', 'metrics.read', 'audit.read'],
  read_only: ['companies.read', 'business.read', 'settings.read', 'metrics.read', 'audit.read'],
};

const world = vi.hoisted(() => ({ capabilities: [] as readonly string[] }));

vi.mock('../lib/supabase', () => ({ supabase: {} }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ signOut: async () => undefined, profile: { email: 'staff@example.com' } }),
}));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({
    platformAccess: { role: 'owner' },
    platformCan: (capability: string) => world.capabilities.includes(capability),
  }),
}));

const { default: AdminSidebar, ADMIN_NAV_ITEMS, ADMIN_NAV_GROUPS, visibleAdminNav } = await import('./AdminSidebar');
const { navCrumbKey } = await import('../lib/navCrumb');
const { translate } = await import('../i18n');

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }),
    setTimeout, clearTimeout,
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

function render(role: keyof typeof ROLE_CAPABILITIES): ReactTestRenderer {
  world.capabilities = ROLE_CAPABILITIES[role];
  let tree!: ReactTestRenderer;
  act(() => { tree = create(createElement(MemoryRouter, null, createElement(AdminSidebar))); });
  return tree;
}

const textOf = (node: ReactTestInstance): string =>
  node.children.map(child => (typeof child === 'string' ? child : textOf(child))).join('');
const groupsOf = (tree: ReactTestRenderer) =>
  tree.root.findAll(node => node.type === 'div' && node.props.role === 'group');
const linksIn = (node: ReactTestInstance) =>
  node.findAll(child => child.type === 'a').map(link => link.props.href as string);
const de = (key: Parameters<typeof translate>[1]) => translate('de', key);

describe('the grouped panel navigation', () => {
  it('draws the home first, then Kunden, Geld, Betrieb and Plattform under their headings, for an owner', () => {
    const tree = render('owner');
    const nav = tree.root.findByType('nav');
    expect(linksIn(nav)[0]).toBe('/admin');
    const groups = groupsOf(tree);
    expect(groups.map(group => group.props['aria-label'])).toEqual(['Kunden', 'Geld', 'Betrieb', 'Plattform']);
    expect(groups.map(linksIn)).toEqual([
      ['/admin/companies', '/admin/freigaben'],
      ['/admin/billing', '/admin/plaene', '/admin/codes'],
      ['/admin/abnahme-diagnose', '/admin/verzeichnisse', '/admin/dokumentanfragen'],
      ['/admin/team', '/admin/protokoll', '/admin/einstellungen'],
    ]);
    // The heading is drawn as text above its entries, not only announced.
    for (const group of groups) expect(textOf(group).startsWith(group.props['aria-label'])).toBe(true);
  });

  it('drops a group with its heading when the role reaches none of its entries', () => {
    // read_only and support hold no billing, pricing or codes capability: no Geld.
    for (const role of ['read_only', 'support'] as const) {
      const labels = groupsOf(render(role)).map(group => group.props['aria-label']);
      expect(labels, role).not.toContain('Geld');
      expect(labels, role).toContain('Kunden');
    }
    // billing holds no business.read: no Betrieb, and Plattform keeps only what it reaches.
    const billing = groupsOf(render('billing'));
    expect(billing.map(group => group.props['aria-label'])).toEqual(['Kunden', 'Geld', 'Plattform']);
    expect(linksIn(billing[2])).toEqual(['/admin/protokoll', '/admin/einstellungen']);
  });

  it('hides each entry the role lacks, and never draws a heading over nothing', () => {
    for (const role of Object.keys(ROLE_CAPABILITIES)) {
      const can = (capability: PlatformCapability) => ROLE_CAPABILITIES[role].includes(capability);
      const { top, groups } = visibleAdminNav(can);
      for (const item of [...top, ...groups.flatMap(group => group.items)]) expect(can(item.requires), item.path).toBe(true);
      for (const group of groups) expect(group.items.length, `${role} ${group.id}`).toBeGreaterThan(0);
      const drawn = new Set([...top, ...groups.flatMap(group => group.items)].map(item => item.path));
      for (const item of ADMIN_NAV_ITEMS) expect(drawn.has(item.path), `${role} ${item.path}`).toBe(can(item.requires));
    }
  });

  it('control: a role with no capability gets no group and no entry', () => {
    const { top, groups } = visibleAdminNav(() => false);
    expect(top).toEqual([]);
    expect(groups).toEqual([]);
  });

  it('puts every grouped entry under a group that exists, in the four the brief names', () => {
    expect(ADMIN_NAV_GROUPS.map(group => de(group.labelKey))).toEqual(['Kunden', 'Geld', 'Betrieb', 'Plattform']);
    const ids = new Set(ADMIN_NAV_GROUPS.map(group => group.id));
    for (const item of ADMIN_NAV_ITEMS) if (item.group) expect(ids.has(item.group), item.path).toBe(true);
    expect(ADMIN_NAV_ITEMS.filter(item => !item.group).map(item => item.path)).toEqual(['/admin']);
  });

  it('in the rail, keeps every entry named and turns a heading into a line a screen reader still hears', () => {
    const tree = render('owner');
    const toggle = tree.root.findAll(node => node.type === 'button' && node.props['aria-controls'] && !String(node.props.className).includes('fixed'))[0];
    act(() => { toggle.props.onClick(); });
    for (const link of tree.root.findByType('nav').findAll(node => node.type === 'a')) {
      expect(typeof link.props['aria-label']).toBe('string');
    }
    for (const group of groupsOf(tree)) {
      const heading = group.findAll(node => node.type === 'p')[0];
      expect(heading.props.className).toBe('sr-only');
      expect(textOf(heading)).toBe(group.props['aria-label']);
    }
  });
});

describe('the topbar crumb over the flat list', () => {
  it('names the new pages and the company page by their section', () => {
    const crumb = (path: string) => {
      const key = navCrumbKey(path, ADMIN_NAV_ITEMS);
      return key && de(key);
    };
    expect(crumb('/admin')).toBe('Heute');
    expect(crumb('/admin/freigaben')).toBe('Freigaben');
    expect(crumb('/admin/codes')).toBe('Codes');
    expect(crumb('/admin/dokumentanfragen')).toBe('Dokumentanfragen');
    expect(crumb('/admin/companies')).toBe('Unternehmen');
    expect(crumb('/admin/companies/7f1c0000-0000-4000-8000-000000000001')).toBe('Unternehmen');
    expect(crumb('/admin/billing')).toBe(de('admin.nav.billing'));
    // The home is `end`: an unknown panel address names no section rather than "Heute".
    expect(crumb('/admin/nirgendwo')).toBeNull();
  });
});
