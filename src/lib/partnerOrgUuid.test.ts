import { describe, expect, it } from 'vitest';
import { loadUberOrgUuid } from './partnerOrgUuid';

type Row = { company_id: string; status: string; uber_org_uuid: string | null; connected_at: string };

const UUID = '5b0a0000-0000-4000-8000-00000000dd01';
const OLDER = '5b0a0000-0000-4000-8000-00000000dd00';
const row = (status: string, uber_org_uuid: string | null, connected_at: string, company_id = 'c1'): Row =>
  ({ company_id, status, uber_org_uuid, connected_at });

/**
 * A client that applies the filters the module sends, so the test measures what
 * the query selects and not only how it is spelled: `.eq('status', 'active')`
 * leaves a `failed` row out, `.neq('status', 'revoked')` keeps it.
 */
function clientOver(rows: Row[], fail = false) {
  const filters: string[] = [];
  const query = (selected: Row[]) => ({
    eq(column: keyof Row, value: unknown) { filters.push(`eq:${column}`); return query(selected.filter(r => r[column] === value)); },
    neq(column: keyof Row, value: unknown) { filters.push(`neq:${column}`); return query(selected.filter(r => r[column] !== value)); },
    order(column: keyof Row, opts: { ascending: boolean }) {
      filters.push(`order:${column}`);
      const sorted = [...selected].sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (opts.ascending ? 1 : -1));
      return query(sorted);
    },
    limit(n: number) { filters.push(`limit:${n}`); return query(selected.slice(0, n)); },
    then(resolve: (answer: { data: unknown; error: unknown }) => void) {
      resolve(fail
        ? { data: null, error: { message: 'boom' } }
        : { data: selected.map(r => ({ uber_org_uuid: r.uber_org_uuid })), error: null });
    },
  });
  const client = { from: (table: string) => ({ select: () => { filters.push(`from:${table}`); return query(rows); } }) };
  return { client: client as unknown as Parameters<typeof loadUberOrgUuid>[1], filters };
}

describe('loadUberOrgUuid: the id off the live connection', () => {
  it('a connection whose last pull failed still holds the id, and the read answers it', async () => {
    // partner_pull_record writes status = 'failed' on any recorded error and leaves uber_org_uuid alone.
    const { client } = clientOver([row('revoked', OLDER, '2026-10-01T00:00:00Z'), row('failed', UUID, '2026-11-01T00:00:00Z')]);
    await expect(loadUberOrgUuid('c1', client)).resolves.toEqual({ read: true, value: UUID });
  });

  it('an active connection answers its id', async () => {
    const { client } = clientOver([row('active', UUID, '2026-11-01T00:00:00Z')]);
    await expect(loadUberOrgUuid('c1', client)).resolves.toEqual({ read: true, value: UUID });
  });

  it('a company whose only connection is revoked has no live id', async () => {
    const { client } = clientOver([row('revoked', OLDER, '2026-10-01T00:00:00Z')]);
    await expect(loadUberOrgUuid('c1', client)).resolves.toEqual({ read: true, value: null });
  });

  it("another company's connection is never read", async () => {
    const { client } = clientOver([row('active', OLDER, '2026-11-01T00:00:00Z', 'c2')]);
    await expect(loadUberOrgUuid('c1', client)).resolves.toEqual({ read: true, value: null });
  });

  it('a live row with no id is a missing id, not a failed read', async () => {
    const { client } = clientOver([row('active', null, '2026-11-01T00:00:00Z')]);
    await expect(loadUberOrgUuid('c1', client)).resolves.toEqual({ read: true, value: null });
  });

  it('a failed read is never a missing id', async () => {
    const { client } = clientOver([row('active', UUID, '2026-11-01T00:00:00Z')], true);
    await expect(loadUberOrgUuid('c1', client)).resolves.toEqual({ read: false });
  });

  it('asks for one live row of the company, newest first', async () => {
    const { client, filters } = clientOver([row('active', UUID, '2026-11-01T00:00:00Z')]);
    await loadUberOrgUuid('c1', client);
    expect(filters).toEqual(['from:partner_connections', 'eq:company_id', 'neq:status', 'order:connected_at', 'limit:1']);
  });
});
