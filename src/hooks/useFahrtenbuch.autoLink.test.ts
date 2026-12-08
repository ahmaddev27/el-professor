import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeCall } from '../test-utils/fakeSupabase';

/**
 * The import's last step: link the notes that wait for the new rides. The rides
 * are written by then, so the step may report a failure and never cause one.
 */

const world = vi.hoisted(() => ({
  rpc: (() => ({ data: null, error: null })) as () => { data: unknown; error: unknown },
}));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  const fake = createFakeSupabase((call: FakeCall) => {
    if (call.table === 'rpc:note_trip_autolink_import') return world.rpc();
    if (call.table === 'fahrtenbuch_imports' && call.op === 'insert') {
      return { data: [{ id: 'imp-1', storage_path: 'p', imported_at: 'x' }], error: null };
    }
    return { data: [], error: null };
  });
  const storage = { from: () => ({ upload: async () => ({ error: null }), remove: async () => ({ error: null }) }) };
  return { supabase: { ...fake.client, storage } };
});
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ effectiveCompanyId: 'company-1', companyScope: { isPlatformSession: false, readOnly: false } }),
}));
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { useFahrtenbuch } = await import('./useFahrtenbuch');

type Api = ReturnType<typeof useFahrtenbuch>;

async function runImport(): Promise<Awaited<ReturnType<Api['createImport']>>> {
  let api!: Api;
  const Probe = () => { api = useFahrtenbuch(); return null; };
  await act(async () => { create(createElement(Probe)); });
  let result!: Awaited<ReturnType<Api['createImport']>>;
  await act(async () => {
    result = await api.createImport({
      month: 10, year: 2026, fileName: 'a.xlsx', fileSha256: 'h1', xlsxBytes: new Uint8Array([1]),
      trips: [{ trip_date: '2026-10-01' } as never],
    });
  });
  return result;
}

describe('createImport links the waiting notes', () => {
  beforeEach(() => { world.rpc = () => ({ data: null, error: null }); });

  it('returns what the link step answered', async () => {
    world.rpc = () => ({ data: { ok: true, notes: 3, linked: 2, skipped: { ambiguous: 1 } }, error: null });
    const r = await runImport();
    expect(r.importId).toBe('imp-1');
    expect(r.autoLink).toEqual({ linked: 2, skipped: { ambiguous: 1 }, failed: 0 });
  });

  it('passes the count of failed notes through', async () => {
    world.rpc = () => ({ data: { ok: true, notes: 3, linked: 1, skipped: {},
      failed: [{ note_id: 'a', hint: 'h' }, { note_id: 'b', hint: 'h' }] }, error: null });
    const r = await runImport();
    expect(r.autoLink).toEqual({ linked: 1, skipped: {}, failed: 2 });
  });

  it('reports no result when no note waited', async () => {
    world.rpc = () => ({ data: { ok: true, notes: 0 }, error: null });
    const r = await runImport();
    expect(r.inserted).toBe(1);
    expect('autoLink' in r).toBe(false);
  });

  it('still succeeds when the call answers an error', async () => {
    world.rpc = () => ({ data: null, error: { message: 'boom' } });
    const r = await runImport();
    expect(r.importId).toBe('imp-1');
    expect(r.autoLink).toEqual({ error: 'boom' });
  });

  it('still succeeds when the call throws', async () => {
    world.rpc = () => { throw new Error('network'); };
    const r = await runImport();
    expect(r.importId).toBe('imp-1');
    expect(r.autoLink).toEqual({ error: 'network' });
  });
});
