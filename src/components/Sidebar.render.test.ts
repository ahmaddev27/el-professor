import { createElement, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The company sidebar's collapsible groups (owner, 14.12.2026): four headings,
 * each a disclosure button; the group holding the active route is always open;
 * the rest remember their state under their own key; the standalone rows stay
 * outside every group. The rail's own behaviour is pinned by
 * sidebarRail.render.test.ts and deliberately untouched here.
 */

vi.mock('../lib/supabase', () => ({ supabase: {} }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ signOut: async () => undefined, isSuperAdmin: false, profile: { email: 'owner@example.com' } }),
}));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({
    isViewingAsCompany: false, activeCompany: null, exitCompany: () => undefined,
    platformAccess: { role: 'owner' }, platformCan: () => true,
  }),
}));
vi.mock('../contexts/CompanySettingsContext', () => ({ useCompanySettings: () => ({ settings: { company_name: 'Testfirma' } }) }));
vi.mock('../contexts/PlanContext', () => ({ usePlan: () => ({ can: () => true, companyModules: {} }) }));

const { default: Sidebar } = await import('./Sidebar');
const rail = await import('./ui/sidebarRail');

let stored: Record<string, string>;

beforeEach(() => {
  stored = {};
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key in stored ? stored[key] : null),
    setItem: (key: string, value: string) => { stored[key] = value; },
  });
  vi.stubGlobal('window', {
    matchMedia: (query: string) => ({
      matches: query === rail.SHELL_DESKTOP_QUERY, // a wide screen, expanded pane
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
    setTimeout, clearTimeout,
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

function render(element: ReactElement, path = '/'): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => { tree = create(createElement(MemoryRouter, { initialEntries: [path] }, element)); });
  return tree;
}

const groupButtons = (tree: ReactTestRenderer) =>
  tree.root.findAll(node => node.type === 'button' && String(node.props['aria-controls']).startsWith('nav-group-'));
const groupButton = (tree: ReactTestRenderer, group: string) =>
  groupButtons(tree).find(node => node.props['aria-controls'] === `nav-group-${group}`)!;
const region = (tree: ReactTestRenderer, group: string) =>
  tree.root.findAll(node => node.props.id === `nav-group-${group}`)[0];
const links = (tree: ReactTestRenderer) => tree.root.findAll(node => node.type === 'a');

describe('the company sidebar groups', () => {
  it('draws the four headings as disclosure buttons, expanded by default', () => {
    const tree = render(createElement(Sidebar, { isSupportAdmin: true }));
    expect(groupButtons(tree).map(node => node.props['aria-controls']))
      .toEqual(['nav-group-office', 'nav-group-finance', 'nav-group-fleet', 'nav-group-admin']);
    for (const button of groupButtons(tree)) expect(button.props['aria-expanded']).toBe(true);
  });

  it('keeps the standalone rows outside every group region', () => {
    const tree = render(createElement(Sidebar, { isSupportAdmin: true }));
    const inRegions = ['office', 'finance', 'fleet', 'admin'].flatMap(group =>
      region(tree, group).findAll(node => node.type === 'a').map(node => node.props.href));
    for (const path of ['/overview', '/fahrtenbuch', '/company-planner']) {
      expect(links(tree).some(node => node.props.href === path)).toBe(true);
      expect(inRegions).not.toContain(path);
    }
  });

  it('collapses a group on click and remembers it', () => {
    const tree = render(createElement(Sidebar, { isSupportAdmin: true }));
    act(() => { groupButton(tree, 'office').props.onClick(); });
    expect(groupButton(tree, 'office').props['aria-expanded']).toBe(false);
    expect(region(tree, 'office').props.hidden).toBe(true);
    expect(JSON.parse(stored['ya-sidebar-groups'])).toContain('office');
  });

  it('forces the group holding the active route open, whatever was stored', () => {
    stored['ya-sidebar-groups'] = JSON.stringify(['finance']);
    const tree = render(createElement(Sidebar, { isSupportAdmin: true }), '/salaries');
    expect(groupButton(tree, 'finance').props['aria-expanded']).toBe(true);
    expect(region(tree, 'finance').props.hidden).toBe(false);
  });

  it('shows notifications under the admin heading but hides admin-only items for a non-admin', () => {
    const tree = render(createElement(Sidebar, { isSupportAdmin: false }));
    const adminHrefs = region(tree, 'admin').findAll(node => node.type === 'a').map(node => node.props.href);
    expect(adminHrefs).toContain('/benachrichtigungen');
    expect(adminHrefs).not.toContain('/users');
  });
});
