import { createElement } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../test-utils/tree';
import type { StundennachweisMailAnswer } from '../lib/sendDocumentClient';

/**
 * The mail dialog of the saved Stundennachweise (brief of 06.12.2026, Part 2):
 * it asks the function first and shows how many administrators the mail
 * reaches, sends only on the second click, reports each mail afterwards, and
 * offers one sheet at a time when the month as one mail is refused. Invented
 * drivers; the function is mocked at the client's one seam.
 */

const world = vi.hoisted(() => ({
  answers: [] as unknown[],
  calls: [] as Array<{ ids: string[]; mode: string }>,
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

vi.mock('../lib/sendDocumentClient', () => ({
  requestStundennachweisMail: async (ids: string[], mode: string) => {
    world.calls.push({ ids: [...ids], mode });
    const next = world.answers.shift();
    if (!next) throw new Error(`no answer queued for ${mode}`);
    return next;
  },
}));
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('./ui', async importOriginal => {
  const original = await importOriginal<typeof import('./ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    // Radix portals cannot be rendered by react-test-renderer: an open dialog
    // draws its children inline.
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: StundennachweisMailDialog } = await import('./StundennachweisMailDialog');

const SHEETS = [
  { id: 'sheet-1', driverName: 'Testfahrer Eins' },
  { id: 'sheet-2', driverName: 'Testfahrerin Zwei' },
];

function answer(over: Partial<StundennachweisMailAnswer>): StundennachweisMailAnswer {
  return {
    ok: true, reason: null, month: 11, year: 2026, sheetCount: 2, recipientCount: 2, alreadyMailed: 0,
    driverNames: SHEETS.map(s => s.driverName), refusedDriverNames: [], delivered: null, results: [], restored: null,
    ...over,
  };
}

async function open(props: { onSent?: () => void; onClose?: () => void } = {}): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(StundennachweisMailDialog, {
      periodLabel: 'November 2026',
      sheets: SHEETS,
      onClose: props.onClose ?? (() => {}),
      onSent: props.onSent,
    }));
  });
  await settle();
  return tree;
}

beforeEach(() => {
  world.answers = [];
  world.calls = [];
});

describe('StundennachweisMailDialog', () => {
  it('asks first, shows the recipients, and sends nothing until the second click', async () => {
    world.answers.push(answer({ recipientCount: 3, alreadyMailed: 1 }));
    const tree = await open();

    expect(world.calls).toEqual([{ ids: ['sheet-1', 'sheet-2'], mode: 'preview' }]);
    const text = textOf(tree);
    expect(text).toContain('stn.mail.recipients.other');
    expect(text).toContain('stn.mail.alreadyMailed.one');
    expect(text).toContain('Testfahrer Eins, Testfahrerin Zwei');
    expect(buttonsLabelled(tree, 'stn.mail.send')).toHaveLength(1);
  });

  it('sends the same sheets and reports each mail, then tells the caller', async () => {
    const onSent = vi.fn();
    world.answers.push(answer({}));
    world.answers.push(answer({
      ok: true, delivered: 2,
      results: [{ to: 'a***@example.com', outcome: 'delivered' }, { to: 'b***@example.com', outcome: 'delivered' }],
    }));
    const tree = await open({ onSent });

    await press(buttonsLabelled(tree, 'stn.mail.send')[0]);

    expect(world.calls[1]).toEqual({ ids: ['sheet-1', 'sheet-2'], mode: 'send' });
    const text = textOf(tree);
    expect(text).toContain('stn.mail.result.summary({"delivered":2,"total":2})');
    expect(text).toContain('a***@example.com');
    expect(text).toContain('b***@example.com');
    expect(text).not.toContain('stn.mail.result.failed');
    expect(buttonsLabelled(tree, 'stn.mail.send')).toHaveLength(0);
    expect(buttonsLabelled(tree, 'stn.mail.retry')).toHaveLength(0);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('a partial delivery is not recorded: it names who did not get it and offers a retry at once', async () => {
    const onSent = vi.fn();
    world.answers.push(answer({}));
    world.answers.push(answer({
      ok: false, reason: 'partial_delivery', delivered: 1, restored: true,
      results: [{ to: 'a***@example.com', outcome: 'delivered' }, { to: 'b***@example.com', outcome: 'failed' }],
    }));
    const tree = await open({ onSent });
    await press(buttonsLabelled(tree, 'stn.mail.send')[0]);

    let text = textOf(tree);
    expect(text).toContain('stn.mail.result.summary({"delivered":1,"total":2})');
    expect(text).toContain('stn.mail.result.failed');
    expect(text).toContain('stn.mail.result.notReached');
    expect(text).toContain('stn.mail.result.retryHint');
    expect(text).not.toContain('stn.mail.result.notRestored');
    // The record was put back, so the caller has nothing to reload.
    expect(onSent).not.toHaveBeenCalled();

    world.answers.push(answer({
      ok: true, delivered: 2,
      results: [{ to: 'a***@example.com', outcome: 'delivered' }, { to: 'b***@example.com', outcome: 'delivered' }],
    }));
    await press(buttonsLabelled(tree, 'stn.mail.retry')[0]);
    expect(world.calls[2]).toEqual({ ids: ['sheet-1', 'sheet-2'], mode: 'send' });
    text = textOf(tree);
    expect(text).toContain('stn.mail.result.summary({"delivered":2,"total":2})');
    expect(text).not.toContain('stn.mail.result.notReached');
    expect(buttonsLabelled(tree, 'stn.mail.retry')).toHaveLength(0);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('says so when the record could not be put back, and lets the caller reload', async () => {
    const onSent = vi.fn();
    world.answers.push(answer({}));
    world.answers.push(answer({
      ok: false, reason: 'partial_delivery', delivered: 1, restored: false,
      results: [{ to: 'a***@example.com', outcome: 'delivered' }, { to: 'b***@example.com', outcome: 'failed' }],
    }));
    const tree = await open({ onSent });
    await press(buttonsLabelled(tree, 'stn.mail.send')[0]);

    const text = textOf(tree);
    expect(text).toContain('stn.mail.result.notRestored');
    expect(text).not.toContain('stn.mail.result.retryHint');
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('a send that reached nobody lists every administrator as not reached and offers a retry', async () => {
    const onSent = vi.fn();
    world.answers.push(answer({}));
    world.answers.push(answer({
      ok: false, reason: 'send_failed', delivered: 0, restored: true,
      results: [{ to: 'a***@example.com', outcome: 'failed' }, { to: 'b***@example.com', outcome: 'failed' }],
    }));
    const tree = await open({ onSent });
    await press(buttonsLabelled(tree, 'stn.mail.send')[0]);

    const text = textOf(tree);
    expect(text).toContain('stn.mail.result.summary({"delivered":0,"total":2})');
    expect(text).toContain('stn.mail.result.notReached');
    expect(buttonsLabelled(tree, 'stn.mail.retry')).toHaveLength(1);
    expect(onSent).not.toHaveBeenCalled();
  });

  it('a claim that could not be written sent nothing: a refusal with no retry button', async () => {
    const onSent = vi.fn();
    world.answers.push(answer({}));
    world.answers.push(answer({ ok: false, reason: 'record_failed' }));
    const tree = await open({ onSent });
    await press(buttonsLabelled(tree, 'stn.mail.send')[0]);

    const text = textOf(tree);
    expect(text).toContain('stn.mail.reason.recordFailed');
    expect(text).not.toContain('stn.mail.result.summary');
    expect(buttonsLabelled(tree, 'stn.mail.retry')).toHaveLength(0);
    expect(onSent).not.toHaveBeenCalled();
  });

  it('an unknown outcome offers no second send and has the caller reload its badges', async () => {
    const onSent = vi.fn();
    world.answers.push(answer({}));
    world.answers.push(answer({ ok: false, reason: 'unknown_outcome' }));
    const tree = await open({ onSent });
    await press(buttonsLabelled(tree, 'stn.mail.send')[0]);

    expect(textOf(tree)).toContain('stn.mail.reason.unknownOutcome');
    expect(buttonsLabelled(tree, 'stn.mail.send')).toHaveLength(0);
    expect(buttonsLabelled(tree, 'stn.mail.retry')).toHaveLength(0);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('offers no send button when the company has no administrator to reach', async () => {
    world.answers.push(answer({ recipientCount: 0 }));
    const tree = await open();
    expect(textOf(tree)).toContain('stn.mail.reason.noRecipients');
    expect(buttonsLabelled(tree, 'stn.mail.send')).toHaveLength(0);
  });

  it('a month too large for one mail is offered sheet by sheet, each checked before it is sent', async () => {
    const onSent = vi.fn();
    world.answers.push(answer({ ok: false, reason: 'too_large', recipientCount: 0 }));
    const tree = await open({ onSent });

    let text = textOf(tree);
    expect(text).toContain('stn.mail.reason.tooLarge');
    expect(text).toContain('stn.mail.single.heading');
    expect(buttonsLabelled(tree, 'stn.mail.send')).toHaveLength(0);

    world.answers.push(answer({ sheetCount: 1, recipientCount: 2 }));
    await press(buttonsLabelled(tree, 'stn.mail.single.check – Testfahrer Eins')[0]);
    expect(world.calls[1]).toEqual({ ids: ['sheet-1'], mode: 'preview' });

    world.answers.push(answer({ sheetCount: 1, delivered: 2,
      results: [{ to: 'a***@example.com', outcome: 'delivered' }, { to: 'b***@example.com', outcome: 'delivered' }] }));
    await press(buttonsLabelled(tree, 'stn.mail.send – Testfahrer Eins')[0]);
    expect(world.calls[2]).toEqual({ ids: ['sheet-1'], mode: 'send' });
    text = textOf(tree);
    expect(text).toContain('stn.mail.result.summary({"delivered":2,"total":2})');
    expect(onSent).toHaveBeenCalledTimes(1);
    // The other sheet is untouched until someone checks it.
    expect(world.calls).toHaveLength(3);
  });

  it('names the drivers a refusal is about', async () => {
    world.answers.push(answer({ ok: false, reason: 'sheet_changed_after_pdf', refusedDriverNames: ['Testfahrerin Zwei'] }));
    const tree = await open();
    expect(textOf(tree)).toContain('stn.mail.reason.changedAfterPdf({"names":"Testfahrerin Zwei"})');
  });
});
