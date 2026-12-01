import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Language } from '../i18n';
import { press, settle, textOf } from '../test-utils/tree';

/**
 * The user menu's role badge. Until 01.12.2026 its four words were German
 * literals, so an English or Arabic screen named the role in German. They come
 * from the dictionaries now, and the German entries keep the exact words the
 * menu always showed. A role a company created is open text and keeps its name.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world: { language: Language; role: string } = { language: 'de', role: 'editor' };

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { email: 'person@example.com' },
    profile: { full_name: 'Person', role: world.role },
    signOut: vi.fn(),
  }),
}));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ isViewingAsCompany: false, activeCompany: null, exitCompany: vi.fn() }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  return {
    useTranslation: () => ({
      language: world.language,
      t: (key: never, vars?: never) => translate(world.language, key, vars),
    }),
  };
});

const { default: UserMenu } = await import('./UserMenu');

let mounted: ReactTestRenderer | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; });

async function openMenu(language: Language, role: string): Promise<string> {
  world.language = language;
  world.role = role;
  await act(async () => { mounted = create(createElement(UserMenu)); });
  await settle(2);
  const toggles = mounted!.root.findAll(node => node.type === 'button');
  expect(toggles).toHaveLength(1);
  await press(toggles[0]);
  return textOf(mounted!);
}

describe('the role badge in the user menu', () => {
  it.each([
    ['de', 'admin', 'Administrator'],
    ['de', 'supervisor', 'Supervisor'],
    ['de', 'editor', 'Bearbeiter'],
    ['de', 'viewer', 'Betrachter'],
    ['en', 'editor', 'Editor'],
    ['en', 'viewer', 'Viewer'],
    ['ar', 'admin', 'مسؤول'],
    ['ar', 'viewer', 'مشاهد'],
  ] as const)('%s, %s: %s', async (language, role, word) => {
    expect((await openMenu(language, role)).split(' | ')).toContain(word);
  });

  it('a role a company created keeps its own name, in Arabic too', async () => {
    const text = await openMenu('ar', 'Disponent');
    expect(text.split(' | ')).toContain('Disponent');
  });
});
