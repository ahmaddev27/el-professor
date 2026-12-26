/**
 * A scripted stand-in for the Supabase client, for tests that need a write to
 * come back the way PostgREST answers one a policy hides: 200, no error, and an
 * empty array for `.select('id')` after a DELETE or UPDATE.
 *
 * Every call is recorded, and `answer` decides what each one returns. The builder
 * is a thenable that accepts any filter method, so a screen's own query chain
 * needs no per-screen fake.
 *
 * An answer may also be a promise, for a test that holds a read in flight and
 * decides when, and in which order, the reads come back. A plain answer still
 * settles at once, exactly as before.
 */

export type FakeOp = 'select' | 'insert' | 'update' | 'delete';
export type FakeAnswer = { data: unknown; error: unknown };
export type FakeReply = FakeAnswer | PromiseLike<FakeAnswer>;

const isPending = (reply: FakeReply): reply is PromiseLike<FakeAnswer> =>
  reply != null && typeof (reply as PromiseLike<FakeAnswer>).then === 'function';

export interface FakeCall {
  table: string;
  op: FakeOp;
  /** Filter methods applied, in order, as `eq:company_id` style tags. */
  filters: string[];
  /** The same filter calls with their arguments, for a fake that must apply a bound. */
  filterArgs?: [string, ...unknown[]][];
  /** What an insert or update was given, so a test can say what was sent. Absent for a read or a delete. */
  payload?: unknown;
}

const WRITES: readonly FakeOp[] = ['insert', 'update', 'delete'];

export function createFakeSupabase(answer: (call: FakeCall) => FakeReply) {
  const calls: FakeCall[] = [];

  const builder = (call: FakeCall, single: { on: boolean }): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'then') {
          return (resolve: (value: FakeAnswer) => void, reject?: (reason: unknown) => void) => {
            const settle = (result: FakeAnswer) => {
              if (single.on && Array.isArray(result.data)) {
                resolve({ ...result, data: result.data[0] ?? null });
              } else {
                resolve(result);
              }
            };
            const reply = answer(call);
            if (isPending(reply)) {
              reply.then(settle, reject);
            } else {
              settle(reply);
            }
          };
        }
        return (...args: unknown[]) => {
          if ((WRITES as readonly string[]).includes(prop) && call.op === 'select') {
            call.op = prop as FakeOp;
            if (prop !== 'delete') call.payload = args[0];
          } else if (prop === 'single' || prop === 'maybeSingle') {
            single.on = true;
          } else if (prop !== 'select') {
            call.filters.push(`${prop}:${String(args[0])}`);
            (call.filterArgs ??= []).push([prop, ...args]);
          }
          return builder(call, single);
        };
      },
    });

  const client = {
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }) },
    // An RPC is recorded as the table `rpc:<name>` with its arguments as the payload.
    rpc: (name: string, args?: unknown) => {
      const call: FakeCall = { table: `rpc:${name}`, op: 'select', filters: [], payload: args };
      calls.push(call);
      return builder(call, { on: false });
    },
    from: (table: string) => {
      const call: FakeCall = { table, op: 'select', filters: [] };
      calls.push(call);
      return builder(call, { on: false });
    },
    // An edge function call is recorded as the table `fn:<name>` with its options as the payload; the answer is
    // what `functions.invoke` resolves to ({ data, error }).
    functions: {
      invoke: (name: string, options?: unknown): Promise<FakeAnswer> => {
        const call: FakeCall = { table: `fn:${name}`, op: 'select', filters: [], payload: options };
        calls.push(call);
        return Promise.resolve(answer(call));
      },
    },
  };

  return { client, calls };
}

/** Calls of one table and operation, in the order they were made. */
export function callsOf(calls: FakeCall[], table: string, op: FakeOp): FakeCall[] {
  return calls.filter(c => c.table === table && c.op === op);
}
