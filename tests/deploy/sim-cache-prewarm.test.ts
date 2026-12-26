import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/*
 * deploy/sim-cache-prewarm.py, the host wrapper that drives notify-expiries'
 * sim_cache_prewarm job one step at a time. The owner's one worry is the box ("بس اووعك تضغط
 * السيرفر"), so most of what is pinned here is what the wrapper does NOT do: nothing while
 * the switch is off, nothing against the other environment, nothing while the box is busy,
 * never two calls at once, and a stop after three failed calls in a row. The rest is that it
 * checks every label the job gave it, once each and in order, and continues where it stopped.
 *
 * The job is a fake HTTP server in this process that gives scripted answers and imports
 * nothing from the code under test: until 26.12.2026 it computed the route step's `full`
 * with the job's own function, and so never saw that the wrapper stopped after the first
 * size. /proc and the disk are files in a temporary directory, and the places are invented:
 * the repository is public.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - the switch read as "anything but false"            -> "does nothing while the switch is off"
 *   - the load gate skipped                               -> "defers without a single call while the box is busy"
 *   - the swap rate never read                            -> "defers when the box starts swapping between two calls"
 *   - the memory gate comparing the wrong way             -> "defers without a single call while the box is busy"
 *   - the batch index saved before its batch was answered -> "continues at the right batch"
 *   - the batch index not saved after a batch             -> "continues at the right batch"
 *   - batches cut at 40 instead of 50                     -> "checks every label it was given"
 *   - the last, shorter batch dropped                     -> "checks every label it was given"
 *   - geocode sent without mode send                      -> "checks every label it was given"
 *   - PROGRESS_VERSION left at 1                          -> "asks a city again that a file of the old version marks done"
 *   - a file without next_batch read as batch 0           -> "asks a city again whose state file has no batch index"
 *     (a real version 1 file trips both walls, so "resets a state file of the old rule" needs both broken)
 *   - forget() leaving the old .kept.jsonl                -> "resets a state file of the old rule"
 *   - geocoder_failed retried instead of giving way       -> "gives way at once when the geocoder is busy"
 *   - the failure count never reset by a success          -> "a success in between resets the count"
 *   - a refused city asked again on the next run          -> "a city the browser refuses is not asked again"
 *   - pool_too_large left out of the handled reasons      -> "a city whose answer is too large is parked"
 *   - the deadline ignored                                -> "stops at the run's deadline"
 *   - pool_unavailable treated as a refusal               -> "a public service that does not answer defers the city"
 *   - a list holding a label twice accepted               -> "counts a list it cannot use"
 *   - a geocode answer for another number of labels taken -> "counts an HTTP error and an unreadable answer"
 *   - http.client.HTTPException left out of the transport errors -> "counts a reply cut short or not HTTP at all"
 *   - the length the reply declared and did not send not checked -> "counts a reply cut short or not HTTP at all"
 *   - the list written before its fresh progress (the old order) -> "asks every label of a list fetched again ..."
 *     (run 3 then asks 110 of the 260 labels: the new list's first three batches are skipped)
 *   - a .env that is not UTF-8 left to raise                -> "refuses a .env that is not UTF-8"
 *   - a default changed (PAUSE 2, REWARM 90, FAILURE_LIMIT 4, MAX_CITIES 2, MIN_MEM 2048) -> "starts from the defaults"
 *   - RecursionError left out of the parse errors ('[' 200 000 times) -> "counts a body nested past Python's recursion limit"
 *   - urlsplit left to raise on 'https://[abc'               -> "refuses a PUBLIC_URL it cannot even split"
 *   - `>=` read as `>`, the limit a day late, or a minute early, for REWARM_DAYS and for RECHECK_DAYS
 *                                                           -> "a city due again" (time.time() is pinned, so the limit is met to the second)
 *   - a finished city due again resumed at an old batch      -> "warms a finished city again from the start at 91 days"
 *   - the fresh progress not written after forget()          -> "starts the city from the beginning when the run was stopped after forget()"
 *     (the old write order is not a control there: at the first move neither order has written anything,
 *     so both leave the same state; that order fails "asks every label of a list fetched again ...")
 * The wrapper as it was before 26.12.2026 (14a80696, run against this file once on 26.12.2026)
 * passes 5 of the 27 tests the file then held: the switch off, the defaults, the lock, the deadline and a refused city
 * not asked again. It fails the other 22:
 *   - `--rungs` is still taken (exit 0, not 2);
 *   - a .env that is not UTF-8 ends in a traceback;
 *   - it reads the list as `pool` and the answer's `labels` as nothing, so every run that gets a list
 *     ends 1 (the busy box, the swap, every label checked, the ten thousand, the right batch after a
 *     refusal, a kill or three failures, the list fetched again, the busy geocoder, the success that
 *     resets the count, a pool too large, a service that does not answer, the cache off);
 *   - the four tests of a state file of the old rule (it keeps no `next_batch` and resets nothing);
 *   - an HTTP error and an unreadable answer, and a list it cannot use (it times out after 60 s);
 *   - a reply cut short (the whole JSON under a longer Content-Length is taken, and the cut chunk is
 *     a traceback).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '../../deploy/sim-cache-prewarm.py');
const KEY = 'test-service-key';
const JOB = 'sim_cache_prewarm';

type Json = Record<string, unknown>;
interface Call { step: string; body: Json; auth: string | undefined }
interface Reply { status: number; json: Json }
type Answer = (body: Json, index: number) => Reply | Promise<Reply>;

/** An invented city's list as the job would answer it: distinct labels, in a fixed order. */
const labelsOf = (city: string, n: number) =>
  Array.from({ length: n }, (_, i) => `Test${i % 2 === 0 ? 'weg' : 'straße'} ${i + 1}, ${10000 + (i % 7)} ${city}, Deutschland`);

const ok = (json: Json): Reply => ({ status: 200, json: { job: JOB, ok: true, ...json } });
const refusal = (reason: string, extra: Json = {}): Reply => ({ status: 200, json: { job: JOB, ok: false, reason, ...extra } });

/** The job as the wrapper sees it when everything works. */
function happy(opts: { cities?: string[]; labels?: number } = {}): Answer {
  const cities = opts.cities ?? ['Teststadt'];
  const n = opts.labels ?? 260;
  return (body) => {
    switch (body.step) {
      case 'plan':
        return ok({ cities });
      case 'pool':
        return ok({ found: n - 40, labels: labelsOf(String(body.city), n) });
      case 'geocode': {
        const asked = (body.labels as string[]).length;
        return ok({ asked, cached: 0, located: asked - 1, unlocated: 1, stored: asked });
      }
      default:
        return { status: 400, json: { ok: false, reason: 'invalid_step' } };
    }
  };
}

interface Edge { url: string; calls: Call[]; answered: Call[]; maxInFlight: number }

const servers: Array<Server | TcpServer> = [];
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => {
    if ('closeAllConnections' in s) s.closeAllConnections();
    s.close(() => done());
  })));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The fake job. `answered` holds the calls it answered with `ok: true`. */
async function fakeEdge(answer: Answer): Promise<Edge> {
  const edge: Edge = { url: '', calls: [], answered: [], maxInFlight: 0 };
  let inFlight = 0;
  const server = createServer((req, res) => {
    inFlight += 1;
    edge.maxInFlight = Math.max(edge.maxInFlight, inFlight);
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw) as Json;
      const index = edge.calls.length;
      const call = { step: String(body.step), body, auth: req.headers.authorization };
      edge.calls.push(call);
      if (req.url !== '/functions/v1/notify-expiries' || req.method !== 'POST') {
        inFlight -= 1;
        res.writeHead(404).end();
        return;
      }
      // A short wait, so two calls in flight at once would overlap here.
      await new Promise((r) => setTimeout(r, 1));
      const reply = await answer(body, index);
      inFlight -= 1;
      if (reply.status === 200 && reply.json.ok === true) edge.answered.push(call);
      res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  servers.push(server);
  edge.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return edge;
}

/** A reply as the job's gateway would write it, whole. */
const wholeReply = (reply: Reply) => {
  const body = Buffer.from(JSON.stringify(reply.json));
  return Buffer.concat([Buffer.from(`HTTP/1.1 ${reply.status} X\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`), body]);
};

/**
 * The fake job over a bare socket, for the replies Node's own server will not write: a body
 * shorter than its Content-Length, a chunk cut short, a status line that is not HTTP. It reads
 * each request whole before it answers, so the wrapper never meets a reset instead.
 */
async function rawEdge(reply: (body: Json, index: number) => Buffer): Promise<Edge> {
  const edge: Edge = { url: '', calls: [], answered: [], maxInFlight: 0 };
  const server = createTcpServer((socket) => {
    let raw = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      raw = Buffer.concat([raw, chunk]);
      const end = raw.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = raw.subarray(0, end).toString('latin1');
      const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
      if (raw.length < end + 4 + length) return;
      const body = JSON.parse(raw.subarray(end + 4, end + 4 + length).toString('utf8')) as Json;
      const auth = /authorization:\s*([^\r\n]*)/i.exec(head)?.[1];
      edge.calls.push({ step: String(body.step), body, auth });
      socket.end(reply(body, edge.calls.length - 1));
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  servers.push(server);
  edge.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return edge;
}

interface Box { load?: string; memAvailableKb?: number; swapTotalKb?: number; swapFreeKb?: number }
type Host = ReturnType<typeof host>;

/** A deploy directory with its .env, a fake /proc, an empty state directory. */
function host(edgeUrl: string, env: Record<string, string> = {}, box: Box = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sim-prewarm-'));
  dirs.push(root);
  const deploy = join(root, 'deploy');
  const proc = join(root, 'proc');
  const state = join(root, 'state');
  mkdirSync(deploy);
  mkdirSync(proc);
  const values: Record<string, string> = {
    PROJECT_NAME: 'ya-mobility-staging',
    PUBLIC_URL: edgeUrl,
    SERVICE_ROLE_KEY: KEY,
    SIM_PREWARM_ENABLED: 'true',
    SIM_PREWARM_PAUSE_SECONDS: '0',
    SIM_PREWARM_CITY_PAUSE_SECONDS: '0',
    SIM_PREWARM_BUSY_WAIT_SECONDS: '0',
    SIM_PREWARM_BUSY_RETRIES: '1',
    SIM_PREWARM_SWAP_SAMPLE_SECONDS: '0',
    SIM_PREWARM_DISK_PATH: root,
    SIM_PREWARM_MIN_DISK_FREE_GB: '0',
    ...env,
  };
  const lines = Object.entries(values).filter(([, v]) => v !== '__absent__').map(([k, v]) => `${k}=${v}`);
  writeFileSync(join(deploy, '.env'), `# synthetic\n${lines.join('\r\n')}\n`);
  writeFileSync(join(proc, 'loadavg'), `${box.load ?? '0.10 0.10 0.10'} 1/100 4242\n`);
  writeFileSync(join(proc, 'meminfo'), [
    'MemTotal:       32000000 kB',
    `MemAvailable:   ${box.memAvailableKb ?? 20_000_000} kB`,
    `SwapTotal:      ${box.swapTotalKb ?? 16_000_000} kB`,
    `SwapFree:       ${box.swapFreeKb ?? 15_000_000} kB`,
    '',
  ].join('\n'));
  return { root, deploy, proc, state };
}

interface Run { code: number; stdout: string; stderr: string }

const childEnv = (h: Host) => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  SIM_PREWARM_DEPLOY_DIR: h.deploy,
  SIM_PREWARM_PROC_ROOT: h.proc,
  SIM_PREWARM_STATE_DIR: h.state,
});

function run(h: Host, args: string[] = ['staging']): Promise<Run> {
  return new Promise((done) => {
    execFile('python3', ['-I', SCRIPT, ...args], { encoding: 'utf8', timeout: 60_000, env: childEnv(h) }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      done({ code, stdout, stderr });
    });
  });
}

const steps = (edge: Edge) => edge.calls.map((c) => c.step);
const times = (step: string, n: number) => Array.from({ length: n }, () => step);
/** The labels of every geocode call the job answered, in the order it answered them. */
const checked = (edge: Edge) => edge.answered.filter((c) => c.step === 'geocode').flatMap((c) => c.body.labels as string[]);
/** The first label of each geocode call, as the index of its batch in the city's list. */
const batchesAsked = (edge: Edge, labels: string[]) =>
  edge.calls.filter((c) => c.step === 'geocode').map((c) => labels.indexOf((c.body.labels as string[])[0]) / 50);
const cityKey = (name: string) => createHash('sha256').update(name, 'utf8').digest('hex');

describe('sim-cache-prewarm.py: what it never does', () => {
  it('does nothing while the switch is off', async () => {
    const edge = await fakeEdge(happy());
    for (const value of ['__absent__', 'false', 'TRUE', '1', 'yes', 'true ']) {
      const h = host(edge.url, { SIM_PREWARM_ENABLED: value });
      const result = await run(h);
      expect(result.code, `${value}: ${result.stderr}`).toBe(0);
      expect(result.stdout).toMatch(/\boff\b/);
    }
    expect(edge.calls).toEqual([]);
  }, 30_000);

  it('refuses the other environment, an unknown argument, a missing .env, a broken setting and the old --rungs', async () => {
    const edge = await fakeEdge(happy());
    const refused: [Record<string, string>, string[]][] = [
      [{ PROJECT_NAME: 'ya-mobility' }, ['staging']],
      [{}, ['production']],
      [{}, ['prod']],
      [{}, []],
      [{}, ['--rungs', '1200']],
      [{ SIM_PREWARM_MAX_LOAD_PER_CPU: 'abc' }, ['staging']],
      [{ SIM_PREWARM_PAUSE_SECONDS: '-1' }, ['staging']],
      [{ SIM_PREWARM_MIN_MEM_AVAILABLE_MB: 'NaN' }, ['staging']],
      // The service key never travels in the clear to another machine.
      [{ PUBLIC_URL: 'http://api.example.test' }, ['staging']],
      [{ SERVICE_ROLE_KEY: '' }, ['staging']],
    ];
    for (const [env, args] of refused) {
      const result = await run(host(edge.url, env), args);
      expect(result.code, `${JSON.stringify(env)} ${args.join(' ')}`).toBe(2);
    }
    const noEnv = host(edge.url);
    rmSync(join(noEnv.deploy, '.env'));
    expect((await run(noEnv)).code).toBe(2);
    expect(edge.calls).toEqual([]);
  }, 30_000);

  it('refuses a PUBLIC_URL it cannot even split with its refusal line, not a traceback', async () => {
    const edge = await fakeEdge(happy());
    // urlsplit raises on an unclosed IPv6 bracket before the wrapper can look at the host.
    const result = await run(host(edge.url, { PUBLIC_URL: 'https://[abc' }));
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toMatch(/^sim-prewarm staging refused=public_url$/m);
    expect(result.stderr).not.toMatch(/Traceback/);
    expect(edge.calls).toEqual([]);
  }, 30_000);

  it('refuses a .env that is not UTF-8 with its refusal line, not a traceback', async () => {
    const edge = await fakeEdge(happy());
    const h = host(edge.url);
    writeFileSync(join(h.deploy, '.env'), Buffer.concat([
      Buffer.from('PROJECT_NAME=ya-mobility-staging\nSIM_PREWARM_ENABLED=true\nSIM_PREWARM_NOTE='),
      Buffer.from([0xff, 0xfe, 0x41]),
      Buffer.from('\n'),
    ]));
    const result = await run(h);
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toMatch(/^sim-prewarm staging refused=env_unreadable$/m);
    expect(result.stderr).not.toMatch(/Traceback/);
    expect(edge.calls).toEqual([]);
  }, 30_000);

  it('starts from the defaults that spare the box when the .env names none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sim-prewarm-'));
    dirs.push(root);
    writeFileSync(join(root, '.env'), '');
    // The wrapper's own reading of an empty .env: its own functions, nothing restated here.
    const probe = [
      'import importlib.util, json, sys',
      "spec = importlib.util.spec_from_file_location('prewarm', sys.argv[1])",
      'module = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(module)',
      'settings = module.read_settings(module.read_env_file(sys.argv[2]))',
      'print(json.dumps(dict(settings, FAILURE_LIMIT=module.FAILURE_LIMIT)))',
    ].join('\n');
    const printed = await new Promise<string>((done, fail) => {
      execFile('python3', ['-I', '-B', '-c', probe, SCRIPT, join(root, '.env')], { encoding: 'utf8', timeout: 30_000 },
        (error, stdout, stderr) => (error ? fail(new Error(stderr)) : done(stdout)));
    });
    expect(JSON.parse(printed)).toEqual({
      PAUSE_SECONDS: 3,
      CITY_PAUSE_SECONDS: 60,
      BUSY_WAIT_SECONDS: 120,
      BUSY_RETRIES: 3,
      MAX_LOAD_PER_CPU: 0.6,
      MIN_MEM_AVAILABLE_MB: 4096,
      MIN_SWAP_FREE_MB: 2048,
      SWAP_SAMPLE_SECONDS: 5,
      MAX_SWAP_PAGES_PER_SECOND: 256,
      MIN_DISK_FREE_GB: 50,
      MAX_RUN_MINUTES: 50,
      MAX_CITIES_PER_RUN: 1,
      RECHECK_DAYS: 30,
      REWARM_DAYS: 91,
      DISK_PATH: '/',
      FAILURE_LIMIT: 3,
    });
  }, 30_000);

  it('defers without a single call while the box is busy', async () => {
    const edge = await fakeEdge(happy());
    const cases: [Box, Record<string, string>, RegExp][] = [
      [{ load: '999.0 999.0 999.0' }, {}, /\bload\b/],
      [{ memAvailableKb: 100_000 }, {}, /\bmemory\b/],
      [{ swapFreeKb: 100_000 }, {}, /\bswap\b/],
      [{}, { SIM_PREWARM_MIN_DISK_FREE_GB: '999999999' }, /\bdisk\b/],
    ];
    for (const [box, env, reason] of cases) {
      const result = await run(host(edge.url, env, box));
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/\bdeferred\b/);
      expect(result.stdout).toMatch(reason);
    }
    expect(edge.calls).toEqual([]);

    // The controls: an idle box with the same settings does call.
    const idle = await run(host(edge.url));
    expect(idle.code, idle.stderr).toBe(0);
    expect(edge.calls.length).toBeGreaterThan(0);
  }, 30_000);

  it('defers when the box starts swapping between two calls', async () => {
    let vmstat = '';
    const swapping = (pages: number) => `nr_free_pages 100\npswpin ${pages}\npswpout ${pages}\n`;
    const working = happy();
    const edge = await fakeEdge((body, i) => {
      // The box starts swapping hard while the plan is answered.
      if (body.step === 'plan') writeFileSync(vmstat, swapping(1_000_000_000));
      return working(body, i);
    });
    const h = host(edge.url, { SIM_PREWARM_BUSY_RETRIES: '0' });
    vmstat = join(h.proc, 'vmstat');
    writeFileSync(vmstat, swapping(0));
    const result = await run(h);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/\bdeferred\b/);
    expect(result.stdout).toMatch(/\bswapping\b/);
    expect(steps(edge)).toEqual(['plan']);

    // The control: a box whose counters stand still is not swapping.
    const calm = await fakeEdge(happy());
    const h2 = host(calm.url, { SIM_PREWARM_BUSY_RETRIES: '0' });
    writeFileSync(join(h2.proc, 'vmstat'), swapping(5));
    const quiet = await run(h2);
    expect(quiet.code, quiet.stderr).toBe(0);
    expect(steps(calm).length).toBeGreaterThan(2);
  }, 30_000);

  it('does not start while another run holds the lock', async () => {
    const edge = await fakeEdge(happy());
    const h = host(edge.url);
    mkdirSync(h.state, { recursive: true });
    const holder = spawn('python3', ['-I', '-c',
      'import fcntl,sys,time\nf=open(sys.argv[1],"a")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("locked",flush=True)\ntime.sleep(20)',
      join(h.state, 'lock')]);
    children.push(holder);
    await new Promise<void>((done) => holder.stdout.once('data', () => done()));
    const result = await run(h);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/already_running/);
    expect(edge.calls).toEqual([]);
  }, 30_000);

  it('stops at the run\'s deadline', async () => {
    const edge = await fakeEdge(happy());
    const result = await run(host(edge.url, { SIM_PREWARM_MAX_RUN_MINUTES: '0' }));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/\bdeadline\b/);
    expect(edge.calls).toEqual([]);
  }, 30_000);
});

describe('sim-cache-prewarm.py: it checks every label it was given, once each and in order', () => {
  it('checks every label it was given, one call at a time, and the next city on the next run', async () => {
    const edge = await fakeEdge(happy({ cities: ['Teststadt', 'Testdorf'], labels: 260 }));
    const h = host(edge.url);
    const first = await run(h);
    expect(first.code, first.stderr).toBe(0);

    // 260 labels: five batches of 50 and one of 10.
    const given = labelsOf('Teststadt', 260);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
    expect(edge.maxInFlight).toBe(1);
    for (const call of edge.calls) expect(call.auth).toBe(`Bearer ${KEY}`);
    const [plan, pool, ...geocodes] = edge.calls;
    expect(plan.body).toEqual({ job: JOB, step: 'plan' });
    expect(pool.body).toEqual({ job: JOB, step: 'pool', city: 'Teststadt' });
    expect(geocodes.map((c) => c.body)).toEqual([0, 50, 100, 150, 200, 250].map((at) => ({
      job: JOB, mode: 'send', step: 'geocode', labels: given.slice(at, at + 50),
    })));
    expect(checked(edge)).toEqual(given);

    // Nothing in the log names a place or an address.
    expect(first.stdout).not.toMatch(/Teststadt|Testdorf|Testweg|Teststraße/);
    expect(first.stdout).toMatch(/\bstatus=done\b/);

    // The state holds what the wrapper needs to resume, readable by its owner only.
    expect(statSync(h.state).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(h.state).filter((n) => n.endsWith('.json'))) {
      expect(statSync(join(h.state, name)).mode & 0o777).toBe(0o600);
    }

    // The next run skips the city that is done and takes the next one.
    edge.calls.length = 0;
    edge.answered.length = 0;
    const second = await run(h);
    expect(second.code, second.stderr).toBe(0);
    expect(steps(edge).slice(0, 2)).toEqual(['plan', 'pool']);
    expect(edge.calls[1].body.city).toBe('Testdorf');
    expect(checked(edge)).toEqual(labelsOf('Testdorf', 260));

    // And a run after both: the plan, nothing else.
    edge.calls.length = 0;
    const third = await run(h);
    expect(third.code, third.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan']);
  }, 60_000);

  it('checks all ten thousand labels the job answers for a large city', async () => {
    const edge = await fakeEdge(happy({ labels: 10_000 }));
    const result = await run(host(edge.url));
    expect(result.code, result.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 200)]);
    expect(checked(edge)).toEqual(labelsOf('Teststadt', 10_000));
  }, 120_000);
});

describe('sim-cache-prewarm.py: it continues where it stopped', () => {
  const given = labelsOf('Teststadt', 260);

  /** Two runs over one state: the first interrupted at batch 3 by `interrupt`, the second not. */
  async function interruptedAtBatch3(interrupt: 'geocoder_failed' | 'store_failed' | 'http_500') {
    const working = happy();
    let failing = true;
    const edge = await fakeEdge((body, i) => {
      if (failing && body.step === 'geocode' && (body.labels as string[])[0] === given[150]) {
        return interrupt === 'http_500' ? { status: 500, json: { error: 'boom' } } : refusal(interrupt);
      }
      return working(body, i);
    });
    const h = host(edge.url);
    const first = await run(h);
    failing = false;
    const firstBatches = batchesAsked(edge, given);
    edge.calls.length = 0;
    const second = await run(h);
    return { edge, first, second, firstBatches, secondBatches: batchesAsked(edge, given), secondSteps: steps(edge) };
  }

  it('continues at the right batch after the geocoder or the cache refused one', async () => {
    for (const reason of ['geocoder_failed', 'store_failed'] as const) {
      const r = await interruptedAtBatch3(reason);
      expect(r.first.code, r.first.stderr).toBe(0);
      expect(r.first.stdout).toMatch(new RegExp(`outcome=deferred reason=${reason}`));
      expect(r.firstBatches).toEqual([0, 1, 2, 3]);
      expect(r.second.code, r.second.stderr).toBe(0);
      expect(r.secondSteps).toEqual(['plan', ...times('geocode', 3)]);
      expect(r.secondBatches).toEqual([3, 4, 5]);
      expect(checked(r.edge)).toEqual(given);
    }
  }, 60_000);

  it('continues at the right batch after three failed calls in a row', async () => {
    const r = await interruptedAtBatch3('http_500');
    expect(r.first.code).toBe(1);
    expect(r.firstBatches).toEqual([0, 1, 2, 3, 3, 3]);
    expect(r.second.code, r.second.stderr).toBe(0);
    expect(r.secondBatches).toEqual([3, 4, 5]);
    expect(checked(r.edge)).toEqual(given);
  }, 60_000);

  it('continues at the right batch after the run was killed while a batch was in flight', async () => {
    const working = happy();
    let hold = true;
    let release: () => void = () => {};
    let arrived: () => void = () => {};
    const atBatch3 = new Promise<void>((r) => { arrived = r; });
    const edge = await fakeEdge(async (body, i) => {
      if (hold && body.step === 'geocode' && (body.labels as string[])[0] === given[150]) {
        arrived();
        await new Promise<void>((r) => { release = r; });
        return { status: 500, json: { error: 'too late' } };
      }
      return working(body, i);
    });
    const h = host(edge.url);
    const child = spawn('python3', ['-I', SCRIPT, 'staging'], { env: childEnv(h) });
    children.push(child);
    await atBatch3;
    const gone = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGKILL');
    await gone;
    hold = false;
    release();
    expect(batchesAsked(edge, given)).toEqual([0, 1, 2, 3]);

    edge.calls.length = 0;
    const second = await run(h);
    expect(second.code, second.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan', ...times('geocode', 3)]);
    expect(batchesAsked(edge, given)).toEqual([3, 4, 5]);
    expect(checked(edge)).toEqual(given);
  }, 60_000);

  /**
   * Run 1 stops at batch 3 and leaves its list unreadable; run 2 fetches a new list and is
   * killed just before its `move`-th file move into the state, through an audit hook in a
   * launcher of the test's own. Run 3 is the test's.
   */
  async function refetchKilledAtMove(move: number) {
    const fresh = labelsOf('Neustadt', 260);
    const working = happy();
    let phase: 'first' | 'second' = 'first';
    const edge = await fakeEdge((body, i) => {
      if (phase === 'first' && body.step === 'geocode' && (body.labels as string[])[0] === given[150]) return refusal('geocoder_failed');
      if (phase === 'second' && body.step === 'pool') return ok({ found: 260, labels: fresh });
      return working(body, i);
    });
    const h = host(edge.url);
    expect((await run(h)).code).toBe(0);
    expect(batchesAsked(edge, given)).toEqual([0, 1, 2, 3]);
    const key = cityKey('Teststadt');
    writeFileSync(join(h.state, `${key}.labels.json`), '{"found": 1, "labels": [');

    phase = 'second';
    edge.calls.length = 0;
    const launcher = [
      'import os, runpy, sys',
      'key, script, move = sys.argv[1], sys.argv[2], int(sys.argv[3])',
      'moves = [0]',
      'def hook(event, args):',
      "    if event == 'os.rename' and os.path.basename(str(args[1])).startswith(key):",
      '        moves[0] += 1',
      '        if moves[0] == move:',
      '            os._exit(137)',
      'sys.addaudithook(hook)',
      'sys.argv = [script] + sys.argv[4:]',
      "runpy.run_path(script, run_name='__main__')",
    ].join('\n');
    const killed = await new Promise<number>((done) => {
      execFile('python3', ['-I', '-c', launcher, key, SCRIPT, String(move), 'staging'], { timeout: 60_000, env: childEnv(h) },
        (error) => done(error ? Number(error.code) : 0));
    });
    expect(killed).toBe(137);
    expect(steps(edge)).toEqual(['plan', 'pool']);
    edge.calls.length = 0;
    edge.answered.length = 0;
    return { edge, h, key, fresh };
  }

  it('asks every label of a list fetched again when the run was stopped between writing the list and its progress', async () => {
    // Killed at the second move, between the two writes that keep the new list, whatever
    // their order: run 3 must ask every label of the list, from the first batch.
    const { edge, h, fresh } = await refetchKilledAtMove(2);
    const third = await run(h);
    expect(third.code, third.stderr).toBe(0);
    expect(checked(edge)).toEqual(fresh);
  }, 60_000);

  it('starts the city from the beginning when the run was stopped after forget() and before the fresh progress was written', async () => {
    // Killed at the first move: forget() has removed the kept list, and the state still holds
    // run 1's batch index. Run 3 must fetch the list again and ask it from the first batch.
    const { edge, h, key, fresh } = await refetchKilledAtMove(1);
    expect(existsSync(join(h.state, `${key}.labels.json`))).toBe(false);
    expect((JSON.parse(readFileSync(join(h.state, `${key}.json`), 'utf8')) as Json).next_batch).toBe(3);
    const third = await run(h);
    expect(third.code, third.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
    expect(batchesAsked(edge, fresh)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(checked(edge)).toEqual(fresh);
  }, 60_000);

  it('gives way at once when the geocoder is busy: the batch is asked once in that run', async () => {
    const r = await interruptedAtBatch3('geocoder_failed');
    expect(r.firstBatches.filter((b) => b === 3)).toHaveLength(1);
  }, 60_000);
});

describe('sim-cache-prewarm.py: a city due again', () => {
  const DAY = 86_400;
  // A whole second, so the state file's stamp and the pinned clock subtract exactly.
  const NOW = Math.floor(Date.now() / 1000);

  /** Writes a city's time stamp `secondsAgo` before NOW into the state file itself. */
  function stamp(h: Host, city: string, field: 'done_at' | 'refused_at', secondsAgo: number) {
    const file = join(h.state, `${cityKey(city)}.json`);
    const progress = JSON.parse(readFileSync(file, 'utf8')) as Json;
    expect(typeof progress[field]).toBe('number');
    progress[field] = NOW - secondsAgo;
    writeFileSync(file, JSON.stringify(progress));
  }

  /** One run with time.time() pinned to NOW (a launcher of the test's own); deadlines and pauses keep time.monotonic(). */
  function runAtNow(h: Host): Promise<Run> {
    const launcher = [
      'import runpy, sys, time',
      'now, script = int(sys.argv[1]), sys.argv[2]',
      'time.time = lambda: now',
      'sys.argv = [script] + sys.argv[3:]',
      "runpy.run_path(script, run_name='__main__')",
    ].join('\n');
    return new Promise((done) => {
      execFile('python3', ['-I', '-c', launcher, String(NOW), SCRIPT, 'staging'], { encoding: 'utf8', timeout: 60_000, env: childEnv(h) },
        (error, stdout, stderr) => done({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr }));
    });
  }

  it('warms a finished city again from the start at 91 days, and not a minute before', async () => {
    const edge = await fakeEdge(happy());
    const h = host(edge.url);
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);

    stamp(h, 'Teststadt', 'done_at', 91 * DAY - 60);
    edge.calls.length = 0;
    expect((await runAtNow(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan']);

    // At the limit to the second: the kept list is dropped, fetched again and asked from the first batch.
    stamp(h, 'Teststadt', 'done_at', 91 * DAY);
    edge.calls.length = 0;
    edge.answered.length = 0;
    const due = await runAtNow(h);
    expect(due.code, due.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
    expect(checked(edge)).toEqual(labelsOf('Teststadt', 260));
  }, 60_000);

  it('asks a refused city again from the start at 30 days, and not a minute before', async () => {
    let refusing = true;
    const working = happy();
    const edge = await fakeEdge((body, i) => (refusing && body.step === 'pool' ? refusal('too_few_addresses', { found: 12 }) : working(body, i)));
    const h = host(edge.url);
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool']);

    // The job would answer now, so a city chosen a minute early would show its pool step.
    refusing = false;
    stamp(h, 'Teststadt', 'refused_at', 30 * DAY - 60);
    edge.calls.length = 0;
    expect((await runAtNow(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan']);

    stamp(h, 'Teststadt', 'refused_at', 30 * DAY);
    edge.calls.length = 0;
    edge.answered.length = 0;
    const due = await runAtNow(h);
    expect(due.code, due.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
    expect(checked(edge)).toEqual(labelsOf('Teststadt', 260));
  }, 60_000);
});

describe('sim-cache-prewarm.py: a state file of the old rule', () => {
  const given = () => labelsOf('Teststadt', 260);

  it('resets a state file of the old rule, and removes what that rule kept', async () => {
    const edge = await fakeEdge(happy());
    const h = host(edge.url);
    mkdirSync(h.state, { recursive: true });
    const key = cityKey('Teststadt');
    // What version 1 wrote for a city it marked done after its first size, a moment ago.
    writeFileSync(join(h.state, `${key}.json`), JSON.stringify({
      v: 1, status: 'done', rung: 1, next_source: 0, done_at: Date.now() / 1000, refused_at: null, deferred_at: null, failed_at: null,
    }));
    writeFileSync(join(h.state, `${key}.pool.json`), JSON.stringify({ found: 3, pool: [['Testweg 1, 10000 Teststadt, Deutschland', 51.1, 7.1]] }));
    writeFileSync(join(h.state, `${key}.kept.jsonl`), `${JSON.stringify({ b: 0, kept: [51.1, 7.1] })}\n`);

    const result = await run(h);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/\bstate=reset\b/);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
    expect(checked(edge)).toEqual(given());
    expect(existsSync(join(h.state, `${key}.pool.json`))).toBe(false);
    expect(existsSync(join(h.state, `${key}.kept.jsonl`))).toBe(false);

    // The control: a city done by the new rule a moment ago is not checked again.
    edge.calls.length = 0;
    const again = await run(h);
    expect(again.code, again.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan']);
  }, 60_000);

  it('asks a city again that a file of the old version marks done, whatever else the file says', async () => {
    const edge = await fakeEdge(happy());
    const h = host(edge.url);
    mkdirSync(h.state, { recursive: true });
    const key = cityKey('Teststadt');
    // Version 1 with every field version 2 reads: only the version tells it from a new file.
    writeFileSync(join(h.state, `${key}.json`), JSON.stringify({
      v: 1, status: 'done', next_batch: 6, done_at: Date.now() / 1000, refused_at: null, deferred_at: null, failed_at: null,
    }));
    writeFileSync(join(h.state, `${key}.labels.json`), JSON.stringify({ found: 260, labels: given() }));

    const result = await run(h);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/\bstate=reset\b/);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
    expect(checked(edge)).toEqual(given());
  }, 60_000);

  it('asks a city again whose state file has no batch index, and checks it from the start', async () => {
    const edge = await fakeEdge(happy());
    const h = host(edge.url);
    mkdirSync(h.state, { recursive: true });
    const key = cityKey('Teststadt');
    writeFileSync(join(h.state, `${key}.json`), JSON.stringify({
      v: 2, status: 'warming', done_at: null, refused_at: null, deferred_at: null, failed_at: null,
    }));
    writeFileSync(join(h.state, `${key}.labels.json`), JSON.stringify({ found: 260, labels: given() }));

    const result = await run(h);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/\bstate=reset\b/);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
    expect(checked(edge)).toEqual(given());
  }, 60_000);

  it('asks for the list again when the kept list cannot be read, and checks it from the start', async () => {
    const working = happy();
    let failing = true;
    const edge = await fakeEdge((body, i) => (failing && body.step === 'geocode' && (body.labels as string[])[0] === given()[150]
      ? refusal('geocoder_failed') : working(body, i)));
    const h = host(edge.url);
    expect((await run(h)).code).toBe(0);
    writeFileSync(join(h.state, `${cityKey('Teststadt')}.labels.json`), '{"found": 1, "labels": [');
    failing = false;
    edge.calls.length = 0;
    edge.answered.length = 0;
    const second = await run(h);
    expect(second.code, second.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
    expect(checked(edge)).toEqual(given());
  }, 60_000);
});

describe('sim-cache-prewarm.py: answers it cannot use', () => {
  it('counts an HTTP error and an unreadable answer as failed calls', async () => {
    for (const bad of [
      { status: 500, json: { error: 'boom' } },
      { status: 200, json: { ok: true } },
      { status: 200, json: { ok: true, asked: 'fifty', cached: 0, located: 0, unlocated: 0, stored: 0 } },
      // A count for another batch than the one sent.
      { status: 200, json: { ok: true, asked: 49, cached: 0, located: 49, unlocated: 0, stored: 49 } },
      // The old answer.
      { status: 200, json: { ok: true, kept: [51.1, 7.1], dropped: 0 } },
    ]) {
      const working = happy();
      const edge = await fakeEdge((body, i) => (body.step === 'geocode' ? bad : working(body, i)));
      const result = await run(host(edge.url));
      expect(result.code, JSON.stringify(bad)).toBe(1);
      expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 3)]);
    }
  }, 60_000);

  it('counts a list it cannot use as a failed call: empty, a label twice, a label too long, the old shape', async () => {
    const one = labelsOf('Teststadt', 3);
    for (const bad of [
      ok({ found: 3, labels: [] }),
      ok({ found: 3, labels: [one[0], one[1], one[0]] }),
      ok({ found: 3, labels: [one[0], `Test${'x'.repeat(200)}weg 1, 10000 Teststadt, Deutschland`] }),
      ok({ found: 3, labels: [one[0], 'Test\u0007weg 1, 10000 Teststadt, Deutschland'] }),
      ok({ found: 3, pool: [[one[0], 51.1, 7.1]] }),
    ]) {
      const working = happy();
      const edge = await fakeEdge((body, i) => (body.step === 'pool' ? bad : working(body, i)));
      const result = await run(host(edge.url));
      expect(result.code, JSON.stringify(bad.json)).toBe(1);
      expect(steps(edge)).toEqual(['plan', ...times('pool', 3)]);
    }
  }, 60_000);

  it('counts a reply cut short or not HTTP at all as a failed call, never a traceback', async () => {
    const working = happy();
    const answer = Buffer.from(JSON.stringify(working({ step: 'pool', city: 'Teststadt' }, 1).json));
    const cut = answer.subarray(0, Math.floor(answer.length / 2));
    const broken: Array<[string, Buffer, string]> = [
      // A whole JSON document, and the reply declared more: read(n) gives it back quietly.
      ['a body shorter than its Content-Length, whole JSON', Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${answer.length + 16}\r\n\r\n`), answer]), 'incomplete'],
      ['a body shorter than its Content-Length, cut JSON', Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${answer.length}\r\n\r\n`), cut]), 'incomplete'],
      // IncompleteRead and BadStatusLine: http.client's own errors, neither OSError nor ValueError.
      ['a chunk cut short', Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${answer.length.toString(16)}\r\n`), cut]), 'unreachable'],
      ['a status line that is not HTTP', Buffer.from('NOT HTTP AT ALL\r\n\r\n'), 'unreachable'],
    ];
    for (const [name, bytes, reason] of broken) {
      const edge = await rawEdge((body, i) => (body.step === 'pool' ? bytes : wholeReply(working(body, i) as Reply)));
      const result = await run(host(edge.url));
      expect(result.stderr, name).not.toMatch(/Traceback/);
      expect(result.code, name).toBe(1);
      expect(steps(edge), name).toEqual(['plan', ...times('pool', 3)]);
      expect(result.stdout, name).toMatch(new RegExp(`outcome=failed step=pool reason=${reason}\\b`));
    }
    // The control: the same socket with whole replies runs the city through.
    const edge = await rawEdge((body, i) => wholeReply(working(body, i) as Reply));
    const whole = await run(host(edge.url));
    expect(whole.code, whole.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
  }, 60_000);

  it('counts a body nested past Python\'s recursion limit as an unreadable answer, never a traceback', async () => {
    // json.loads raises RecursionError there, which is not a ValueError.
    const working = happy();
    const nested = Buffer.from('['.repeat(200_000));
    const reply = Buffer.concat([
      Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${nested.length}\r\nConnection: close\r\n\r\n`), nested]);
    const edge = await rawEdge((body, i) => (body.step === 'pool' ? reply : wholeReply(working(body, i) as Reply)));
    const result = await run(host(edge.url));
    expect(result.stderr).not.toMatch(/Traceback/);
    expect(result.code).toBe(1);
    expect(steps(edge)).toEqual(['plan', ...times('pool', 3)]);
    expect(result.stdout).toMatch(/outcome=failed step=pool reason=unreadable\b/);
  }, 30_000);

  it('a success in between resets the count', async () => {
    const working = happy();
    let geocodeCall = 0;
    const edge = await fakeEdge((body, i) => {
      if (body.step === 'geocode') {
        geocodeCall += 1;
        if ([1, 2, 4, 5].includes(geocodeCall)) return { status: 500, json: { error: 'boom' } };
      }
      return working(body, i);
    });
    const result = await run(host(edge.url));
    expect(result.code, result.stderr).toBe(0);
    expect(checked(edge)).toEqual(labelsOf('Teststadt', 260));
  }, 60_000);

  it('a city the browser refuses is not asked again until it is due', async () => {
    const working = happy();
    const edge = await fakeEdge((body, i) => (body.step === 'pool' ? refusal('too_few_addresses', { found: 12 }) : working(body, i)));
    const h = host(edge.url);
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool']);
    edge.calls.length = 0;
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan']);
  }, 30_000);

  it('a city whose answer is too large is parked like a refused one, and the log names no city', async () => {
    const working = happy();
    const edge = await fakeEdge((body, i) => (body.step === 'pool' ? refusal('pool_too_large') : working(body, i)));
    const h = host(edge.url);
    const first = await run(h);
    expect(first.code).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool']);
    expect(first.stdout + first.stderr).toContain('refused=pool_too_large');
    expect(first.stdout + first.stderr).not.toContain('Teststadt');
    edge.calls.length = 0;
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan']);
  }, 30_000);

  it('a public service that does not answer defers the city to the next run', async () => {
    let busy = true;
    const working = happy();
    const edge = await fakeEdge((body, i) => (busy && body.step === 'pool' ? refusal('pool_unavailable') : working(body, i)));
    const h = host(edge.url);
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool']);
    busy = false;
    edge.calls.length = 0;
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 6)]);
  }, 30_000);

  it('stops the run when the shared cache is off', async () => {
    const working = happy();
    const edge = await fakeEdge((body, i) => (body.step === 'geocode' ? refusal('cache_off') : working(body, i)));
    const result = await run(host(edge.url));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/cache_off/);
    expect(steps(edge)).toEqual(['plan', 'pool', 'geocode']);
  }, 30_000);
});
