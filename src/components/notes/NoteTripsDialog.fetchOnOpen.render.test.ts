import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callsOf, createFakeSupabase, type FakeAnswer, type FakeCall } from '../../test-utils/fakeSupabase';
import { settle, textOf } from '../../test-utils/tree';
import type { Proposal } from '../../utils/noteTripProposals';

/**
 * The dialog looks in our own trips first and asks Reidey only when none answers the note (owner, 26.12.2026: "no
 * load"). One question per opening and per return to the tab, never on a filter change or a proposal that arrives
 * later; the reads it makes afterwards are silent and only the read that started last writes anything.
 *
 * Mutation controls (each turns at least one test red; restore it and the file is green):
 * - "our trips first" at the opening: ask whatever the read reported (`report` ignores `answered`):
 *   "a fitting trip in the database" fails;
 * - "our trips first" on a return: the wake handler asks Reidey instead of reading our list:
 *   "a return reads our own list" and "a fitting trip … on a return" fail;
 * - the own days: `ourTripsAnswerNote` reads `noteTripWindow` instead of `noteOwnDays`: "a trip of the day before" fails;
 * - the edit-right condition: `enabled: reideyConnected` without `&& mayEdit`: "without the edit right" fails;
 * - the read counter: drop `if (seq !== readSeq.current) return;` after the loads: "an older read" fails;
 * - the one-time plate seed: drop the `seededFor` check: "entries > 0 reads again" fails;
 * - the ask's time limit: `askReideyForTrips` returns the bare call, no race with the limit: "an ask that never settles" fails;
 * - the 8 s timer: re-read on `busy` without the opening check: "not after closing" fails.
 */

const world = vi.hoisted(() => ({ fake: null as unknown }));
vi.mock('../../lib/supabase', () => ({ get supabase() { return world.fake; } }));
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../../contexts/LanguageContext', async () => {
  const { translate } = await import('../../i18n');
  const value = {
    language: 'de',
    t: (key: never, vars?: never) => translate('de', key, vars),
    tPlural: (keys: { one: never; other: never }, count: number, vars?: never) =>
      translate('de', count === 1 ? keys.one : keys.other, { ...(vars ?? {}), count } as never),
  };
  return { useTranslation: () => value };
});
vi.mock('../ui', async importOriginal => {
  const original = await importOriginal<typeof import('../ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
  };
});

const { NoteTripsDialog } = await import('./NoteTripsDialog');
const { ASK_LIMIT_MS } = await import('../../lib/tripExportsFetch');

const COMPANY = 'c0ffee00-0000-4000-8000-000000000001';
const DRIVER = 'd0000000-0000-4000-8000-000000000001';
const PLATE = 'XX-AB 100';
const NOTE = {
  id: 'n0000000-0000-4000-8000-000000000001', driver_id: DRIVER, driverName: 'Fahrer Eins',
  note_date: '2026-11-03T08:00:00Z', start_date: '2026-11-03', end_date: '2026-11-03', plate: PLATE,
};

const trip = (id: string, date: string, start: string, extra: Record<string, unknown> = {}) => ({
  id, trip_date: date, start_time: start, end_time: '23:30:00', car_identifier: PLATE,
  route_start: 'Musterweg 1', route_end: 'Musterweg 9', original_driver_id: DRIVER, original_driver_name: 'Fahrer Eins',
  assigned_driver_id: DRIVER, assigned_driver_name: 'Fahrer Eins', is_canceled: false, is_simulated: false,
  assignment_planning_run_id: null, uber_trip_uuid: null, ...extra,
});
/** A second note, two days later: the rides of the first note's day do not answer it. */
const LATER_NOTE = {
  ...NOTE, id: 'n0000000-0000-4000-8000-000000000002',
  note_date: '2026-11-05T08:00:00Z', start_date: '2026-11-05', end_date: '2026-11-05',
};

/** A ride of the note's own day: our trips answer the note. */
const FITTING = trip('t-own-day', '2026-11-03', '08:11:00');
/** The same car and time on the day before: in the list's window, but it does not answer the note. */
const DAY_BEFORE = trip('t-day-before', '2026-11-02', '08:11:00');

const PROPOSAL = {
  ...FITTING, note_id: NOTE.id, trip_id: FITTING.id, proposal_rank: 1, distance_seconds: 60,
  vehicle_match: 'car', previously_removed: false,
} as unknown as Proposal;

const FETCH = 'fn:trip-exports-fetch';
type Reply = FakeAnswer | Promise<FakeAnswer>;
const answer = (body: unknown): FakeAnswer => ({ data: body, error: null });
const httpError = (status: number): FakeAnswer => ({
  data: null, error: { name: 'FunctionsHttpError', context: { status, clone: () => ({ json: async () => ({}) }) } },
});

let trips: unknown[];
let tripsReply: (call: FakeCall) => Reply;
let linksReply: () => Reply;
let exportRows: unknown[];
let fetchReply: () => Reply;
let calls: FakeCall[];

/** A minimal page: window and document as event targets, the page visible. */
let page: { window: EventTarget; document: EventTarget & { visibilityState: string } };

beforeEach(() => {
  trips = [];
  tripsReply = () => ({ data: trips, error: null });
  linksReply = () => ({ data: [], error: null });
  exportRows = [];
  fetchReply = () => answer({ ok: true, state: 'fetched', entries: 0 });
  const fake = createFakeSupabase(call => {
    if (call.table === FETCH) return fetchReply();
    if (call.table === 'fahrtenbuch_trips') return tripsReply(call);
    if (call.table === 'driver_note_trips') return linksReply();
    if (call.table === 'partner_trip_exports') return { data: exportRows, error: null };
    return { data: [], error: null };
  });
  world.fake = fake.client;
  calls = fake.calls;
  page = { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) };
  vi.stubGlobal('window', page.window);
  vi.stubGlobal('document', page.document);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const asked = () => calls.filter(c => c.table === FETCH).length;
/** Every load reads the links first, once (the fake answers one short page). */
const reads = () => callsOf(calls, 'driver_note_trips', 'select').length;
const status = (tree: ReactTestRenderer) => tree.root.findAll(n => n.type === 'p' && n.props.role === 'status');
const boxes = (tree: ReactTestRenderer) => tree.root.findAll(n => n.type === 'input' && n.props.type === 'checkbox');
const plateSelect = (tree: ReactTestRenderer) => tree.root.find(n => n.type === 'select');

interface OpenProps {
  note?: typeof NOTE | null;
  reideyConnected?: boolean;
  mayEdit?: boolean;
  proposals?: Proposal[];
  onChanged?: () => void;
}

const element = (props: OpenProps) => createElement(NoteTripsDialog, {
  note: props.note === undefined ? NOTE : props.note, companyId: COMPANY, mayEdit: props.mayEdit ?? true,
  proposals: props.proposals ?? [], reideyConnected: props.reideyConnected ?? true,
  onClose: vi.fn(), onChanged: props.onChanged ?? vi.fn(),
});

async function open(props: OpenProps = {}): Promise<{ tree: ReactTestRenderer; update: (next: OpenProps) => Promise<void> }> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(element(props)); });
  await settle(10);
  let current = props;
  return {
    tree,
    update: async next => {
      current = { ...current, ...next };
      await act(async () => { tree.update(element(current)); });
      await settle(10);
    },
  };
}

async function comeBack(...events: ('focus' | 'visibilitychange')[]) {
  await act(async () => {
    for (const event of events) (event === 'focus' ? page.window : page.document).dispatchEvent(new Event(event));
  });
  await settle(10);
}

describe('NoteTripsDialog: our trips first, Reidey only when none answers the note', () => {
  it('a fitting trip in the database means no invoke at all, at the opening and on a return', async () => {
    trips = [FITTING];
    const { tree } = await open();
    expect(asked()).toBe(0);
    await comeBack('focus');
    expect(reads()).toBe(2);
    expect(asked()).toBe(0);
    expect(status(tree)).toHaveLength(0);
  });

  it('a trip of the day before does not answer the note: Reidey is asked exactly once', async () => {
    trips = [DAY_BEFORE];
    const { tree } = await open();
    expect(asked()).toBe(1);
    expect(calls.find(c => c.table === FETCH)?.payload).toEqual({ method: 'POST' });
    expect(textOf(tree)).toContain('Gerade mit Reidey abgeglichen.');
  });

  it('nothing at all asks exactly once', async () => {
    await open();
    expect(asked()).toBe(1);
  });

  it('a live link or an offered proposal answers the note', async () => {
    linksReply = () => ({ data: [{ id: 'l-1', trip_id: DAY_BEFORE.id, note_id: NOTE.id, note: null }], error: null });
    trips = [DAY_BEFORE];
    await open();
    expect(asked()).toBe(0);

    linksReply = () => ({ data: [], error: null });
    calls.length = 0;
    trips = [FITTING];
    await open({ proposals: [PROPOSAL] });
    expect(asked()).toBe(0);
  });

  it('asks nothing after a failed read', async () => {
    tripsReply = () => ({ data: null, error: { message: 'down' } });
    const { tree } = await open();
    expect(textOf(tree)).toContain('konnten nicht geladen werden');
    expect(asked()).toBe(0);
  });

  it('asks nothing when a filter is changed or a proposal arrives', async () => {
    trips = [FITTING];
    const { tree, update } = await open();
    await act(async () => { plateSelect(tree).props.onChange({ target: { value: '' } }); });
    await settle(6);
    await update({ proposals: [PROPOSAL] });
    expect(reads()).toBe(2);
    expect(asked()).toBe(0);

    // Unanswered: the opening asked once, and a proposal arriving later is not a second opening, even when its read
    // still finds nothing that answers the note (its trip was withdrawn).
    calls.length = 0;
    const gone = trip('t-gone', '2026-11-02', '09:00:00', { uber_trip_uuid: 'u-gone' });
    trips = [DAY_BEFORE, gone];
    exportRows = [{ uber_trip_uuid: 'u-gone', state: 'withdrawn' }];
    const second = await open();
    expect(asked()).toBe(1);
    await second.update({ proposals: [{ ...PROPOSAL, ...gone, trip_id: gone.id } as unknown as Proposal] });
    expect(reads()).toBe(2);
    expect(asked()).toBe(1);
  });

  it('asks nothing without a connection, nor without the edit right', async () => {
    const { tree } = await open({ reideyConnected: false });
    expect(asked()).toBe(0);
    expect(status(tree)).toHaveLength(0);
    await open({ mayEdit: false });
    expect(asked()).toBe(0);
  });

  it('a connection that arrives late asks once', async () => {
    const { update } = await open({ reideyConnected: false });
    expect(asked()).toBe(0);
    await update({ reideyConnected: true });
    expect(asked()).toBe(1);
    await update({ reideyConnected: false });
    await update({ reideyConnected: true });
    expect(asked()).toBe(1);
  });

  it('a return reads our own list, shows a ride the ring has brought, and does not ask for an answered note', async () => {
    const { tree } = await open();
    expect(asked()).toBe(1);
    expect(textOf(tree)).not.toContain('08:11');
    trips = [FITTING];
    await comeBack('focus');
    expect(reads()).toBe(2);
    expect(textOf(tree)).toContain('08:11');
    expect(asked()).toBe(1);
  });

  it('a return asks once although two events arrive, and nothing while the page is hidden', async () => {
    await open();
    expect(asked()).toBe(1);
    await comeBack('focus', 'visibilitychange');
    expect(reads()).toBe(2);
    expect(asked()).toBe(2);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    page.document.visibilityState = 'hidden';
    await act(async () => { vi.advanceTimersByTime(2_050); });
    await comeBack('visibilitychange');
    expect(reads()).toBe(2);
  });

  it('an ask that never settles is given up after the limit, so a return asks again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fetchReply = () => new Promise<FakeAnswer>(() => {});
    const { tree } = await open();
    expect(asked()).toBe(1);
    expect(textOf(tree)).toContain('Reidey wird nach neu exportierten Fahrten gefragt');
    await comeBack('focus');
    expect(asked()).toBe(1); // still asking: no second ask while the first is open
    await act(async () => { vi.advanceTimersByTime(ASK_LIMIT_MS + 1); });
    await settle(10);
    expect(status(tree)).toHaveLength(1);
    expect(textOf(tree)).not.toContain('Reidey wird nach neu exportierten Fahrten gefragt');
    await comeBack('focus');
    expect(asked()).toBe(2);
  });

  it('entries > 0 reads again and keeps the ticks and a plate filter set to "all"', async () => {
    trips = [DAY_BEFORE];
    let release!: () => void;
    fetchReply = () => new Promise(resolve => { release = () => resolve(answer({ ok: true, state: 'fetched', entries: 2 })); });
    const onChanged = vi.fn();
    const { tree } = await open({ onChanged });
    expect(plateSelect(tree).props.value).toBe('XXAB100');
    expect(textOf(tree)).toContain('Reidey wird nach neu exportierten Fahrten gefragt');
    // While Reidey is asked, the list from the database is on the screen and can be used.
    await act(async () => { boxes(tree)[0].props.onChange({ target: { checked: true } }); });
    await act(async () => { plateSelect(tree).props.onChange({ target: { value: '' } }); });
    await act(async () => { release(); });
    await settle(10);
    expect(reads()).toBe(2);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(boxes(tree)[0].props.checked).toBe(true);
    expect(plateSelect(tree).props.value).toBe('');
  });

  it('entries 0 does not read again', async () => {
    const onChanged = vi.fn();
    await open({ onChanged });
    expect(asked()).toBe(1);
    expect(reads()).toBe(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('unavailable keeps the list and says so; a 403 draws nothing', async () => {
    trips = [DAY_BEFORE];
    fetchReply = () => answer({ ok: false, reason: 'unavailable', entries: 0 });
    const first = await open();
    expect(textOf(first.tree)).toContain('Reidey konnte gerade nicht abgefragt werden.');
    expect(textOf(first.tree)).toContain('08:11');

    fetchReply = () => httpError(403);
    const second = await open();
    expect(asked()).toBe(2);
    expect(status(second.tree)).toHaveLength(0);
    expect(textOf(second.tree)).toContain('08:11');
  });

  it('says why a token is refused', async () => {
    fetchReply = () => answer({ ok: false, reason: 'token_rejected', entries: 0 });
    const { tree } = await open();
    expect(textOf(tree)).toContain('Der Partner hat den Token abgelehnt.');
  });

  it('busy reads once after 8 s, and not after closing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fetchReply = () => answer({ ok: true, state: 'busy', entries: 0 });
    const { tree } = await open();
    expect(textOf(tree)).toContain('Reidey wird nach neu exportierten Fahrten gefragt');
    expect(reads()).toBe(1);
    await act(async () => { vi.advanceTimersByTime(7_999); });
    await settle(6);
    expect(reads()).toBe(1);
    await act(async () => { vi.advanceTimersByTime(1); });
    await settle(10);
    expect(reads()).toBe(2);
    expect(status(tree)).toHaveLength(0);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await settle(6);
    expect(reads()).toBe(2);
    expect(asked()).toBe(1);

    calls.length = 0;
    const second = await open();
    expect(reads()).toBe(1);
    await second.update({ note: null });
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await settle(6);
    expect(reads()).toBe(1);
  });

  it('busy reads nothing after another note is opened, nor after the dialog is gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    trips = [FITTING];
    fetchReply = () => answer({ ok: true, state: 'busy', entries: 0 });
    const first = await open({ note: LATER_NOTE });
    expect(asked()).toBe(1);
    await first.update({ note: NOTE });
    expect(reads()).toBe(2);
    expect(asked()).toBe(1);
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await settle(6);
    expect(reads()).toBe(2);

    calls.length = 0;
    const second = await open({ note: LATER_NOTE });
    expect(asked()).toBe(1);
    await act(async () => { second.tree.unmount(); });
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await settle(6);
    expect(reads()).toBe(1);
  });

  it('a late answer of an earlier opening is ignored', async () => {
    trips = [FITTING];
    let release!: () => void;
    fetchReply = () => new Promise(resolve => { release = () => resolve(answer({ ok: true, state: 'fetched', entries: 2 })); });
    const onChanged = vi.fn();
    const { tree, update } = await open({ note: LATER_NOTE, onChanged });
    expect(asked()).toBe(1);
    await update({ note: NOTE });
    expect(reads()).toBe(2);
    await act(async () => { release(); });
    await settle(10);
    expect(reads()).toBe(2);
    expect(onChanged).not.toHaveBeenCalled();
    expect(status(tree)).toHaveLength(0);
  });

  it('an older read never overwrites a newer one', async () => {
    trips = [DAY_BEFORE];
    let releaseFirst!: () => void;
    let first = true;
    tripsReply = () => {
      if (!first) return { data: trips, error: null };
      first = false;
      return new Promise(resolve => { releaseFirst = () => resolve({ data: [DAY_BEFORE], error: null }); });
    };
    const { tree } = await open();
    // The opening read hangs; a return reads again and finds the ride the ring has brought.
    trips = [DAY_BEFORE, FITTING];
    await comeBack('focus');
    expect(textOf(tree)).toContain('08:11');
    expect(boxes(tree).length).toBe(2);
    await act(async () => { releaseFirst(); });
    await settle(10);
    expect(boxes(tree).length).toBe(2);
    // The opening's read decided nothing: the return's read found the note answered.
    expect(asked()).toBe(0);
  });

  it('a failed silent read keeps the list, and is a failed load when nothing was loaded', async () => {
    trips = [FITTING];
    const { tree } = await open();
    tripsReply = () => ({ data: null, error: { message: 'down' } });
    await comeBack('focus');
    expect(reads()).toBe(2);
    expect(textOf(tree)).toContain('08:11');
    expect(textOf(tree)).not.toContain('konnten nicht geladen werden');

    // The opening's read hangs and the return's read fails: nothing was ever loaded, so it says so.
    calls.length = 0;
    let hang = true;
    tripsReply = () => {
      if (hang) { hang = false; return new Promise<FakeAnswer>(() => undefined); }
      return { data: null, error: { message: 'down' } };
    };
    const second = await open();
    await comeBack('focus');
    expect(textOf(second.tree)).toContain('konnten nicht geladen werden');
    expect(asked()).toBe(0);
  });

  it('draws the exported-trips empty text for a connected company, the old one without a connection', async () => {
    fetchReply = () => answer({ ok: false, reason: 'not_connected', entries: 0 });
    const connected = await open();
    expect(textOf(connected.tree)).toContain('Keine exportierten Fahrten');
    expect(textOf(connected.tree)).toContain('In Reidey unter „El-Professor-Fahrten“');
    expect(status(connected.tree)).toHaveLength(0);

    const plain = await open({ reideyConnected: false });
    expect(textOf(plain.tree)).not.toContain('Keine exportierten Fahrten');
    expect(textOf(plain.tree)).not.toContain('Reidey');
  });

  it('keeps the filtered and the withheld empty texts for a connected company', async () => {
    trips = [trip('t-other-car', '2026-11-03', '08:11:00', { car_identifier: 'XX-ZZ 900' })];
    const filtered = await open();
    expect(textOf(filtered.tree)).toContain('Keine Fahrt passt zum Filter');
    expect(textOf(filtered.tree)).not.toContain('Keine exportierten Fahrten');

    trips = [trip('t-withdrawn', '2026-11-03', '08:11:00', { uber_trip_uuid: 'u-withdrawn' })];
    exportRows = [{ uber_trip_uuid: 'u-withdrawn', state: 'withdrawn' }];
    const withheld = await open();
    expect(textOf(withheld.tree)).toContain('Keine Fahrt kann zugeordnet werden');
    expect(textOf(withheld.tree)).not.toContain('Keine exportierten Fahrten');
  });
});
