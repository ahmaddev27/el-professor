import { createElement, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '../test-utils/tree';
import { translate } from '../i18n';

/**
 * "Angemeldet bleiben" on the sign-in screen: unticked by default, labelled,
 * described by its hint, and handed to every way in on the screen — the
 * password sign-in as `{ remember }`, the passkey and Google buttons as a prop.
 *
 * The dictionary is the real German one, so a key missing from it renders as
 * the key and fails here.
 */

const signIn = vi.fn(async () => ({ error: null }));
const buttonProps: Record<string, Record<string, unknown>> = {};

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ signIn, authNotice: null, clearAuthNotice: () => {} }),
  BLOCK_MESSAGE_KEYS: {},
}));
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: (key: never) => translate('de', key), tPlural: () => '' }),
}));
vi.mock('./auth/AuthShell', () => ({
  default: ({ children }: { children: ReactNode }) => createElement('main', null, children),
}));
vi.mock('./legal/LegalLinks', () => ({ LegalLinks: () => null }));
vi.mock('../hooks/usePasskeysEnabled', () => ({ usePasskeysEnabled: () => false }));
vi.mock('./auth/PasskeyButton', () => ({
  default: (props: Record<string, unknown>) => { buttonProps.passkey = props; return null; },
}));
vi.mock('./auth/GoogleButton', () => ({
  default: (props: Record<string, unknown>) => { buttonProps.google = props; return null; },
}));

const { default: LoginForm } = await import('./LoginForm');

async function draw(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(MemoryRouter, null, createElement(LoginForm)));
  });
  await settle();
  return renderer;
}

const checkboxOf = (tree: ReactTestRenderer): ReactTestInstance =>
  tree.root.find(node => node.type === 'input' && node.props.type === 'checkbox');

const textOfNode = (node: ReactTestInstance): string =>
  node.children.map(child => (typeof child === 'string' ? child : textOfNode(child))).join('');

async function fillAndSubmit(tree: ReactTestRenderer): Promise<void> {
  const email = tree.root.find(node => node.type === 'input' && node.props.type === 'email');
  const password = tree.root.find(node => node.type === 'input' && node.props.type === 'password');
  await act(async () => { email.props.onChange({ target: { value: 'user-a' } }); });
  await act(async () => { password.props.onChange({ target: { value: 'not-a-real-password' } }); });
  const form = tree.root.find(node => node.type === 'form');
  await act(async () => { await form.props.onSubmit({ preventDefault: () => {} }); });
}

async function tick(tree: ReactTestRenderer, checked: boolean): Promise<void> {
  await act(async () => { checkboxOf(tree).props.onChange({ target: { checked } }); });
}

beforeEach(() => {
  signIn.mockClear();
  for (const key of Object.keys(buttonProps)) delete buttonProps[key];
});

describe('the "Angemeldet bleiben" box', () => {
  it('is there, unticked, inside the form', async () => {
    const tree = await draw();
    const box = checkboxOf(tree);
    expect(box.props.checked).toBe(false);
    const form = tree.root.find(node => node.type === 'form');
    expect(form.findAll(node => node === box)).toHaveLength(1);
  });

  it('is labelled by its own words and described by the hint', async () => {
    const tree = await draw();
    const box = checkboxOf(tree);
    const label = tree.root.find(node => node.type === 'label' && node.props.htmlFor === box.props.id);
    expect(textOfNode(label)).toBe('Angemeldet bleiben');

    const hint = tree.root.find(node => node.type === 'p' && node.props.id === box.props['aria-describedby']);
    expect(textOfNode(hint)).toBe(translate('de', 'auth.rememberMeHint'));
    expect(textOfNode(hint)).toContain('eigenen Gerät');
  });

  it('reaches signIn as { remember: true } when ticked', async () => {
    const tree = await draw();
    await tick(tree, true);
    await fillAndSubmit(tree);
    expect(signIn).toHaveBeenCalledWith('user-a', 'not-a-real-password', { remember: true });
  });

  it('control: reaches signIn as { remember: false } when left alone', async () => {
    const tree = await draw();
    await fillAndSubmit(tree);
    expect(signIn).toHaveBeenCalledWith('user-a', 'not-a-real-password', { remember: false });
  });

  it('control: unticking again sends false', async () => {
    const tree = await draw();
    await tick(tree, true);
    await tick(tree, false);
    await fillAndSubmit(tree);
    expect(signIn).toHaveBeenCalledWith('user-a', 'not-a-real-password', { remember: false });
  });

  it('is handed to the passkey and Google buttons too', async () => {
    const tree = await draw();
    expect(buttonProps.passkey?.remember).toBe(false);
    expect(buttonProps.google?.remember).toBe(false);
    await tick(tree, true);
    expect(buttonProps.passkey?.remember).toBe(true);
    expect(buttonProps.google?.remember).toBe(true);
  });
});
