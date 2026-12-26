import { execFile, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { chosenForRung, rungsUpTo, type PrewarmPoint } from '../../supabase/functions/_shared/sim-prewarm-core';

/*
 * deploy/sim-cache-prewarm.py, the host wrapper that drives notify-expiries'
 * sim_cache_prewarm job one step at a time. The owner's one worry is the box ("بس اووعك تضغط
 * السيرفر"), so what is pinned here is mostly what the wrapper does NOT do: nothing while
 * the switch is off, nothing against the other environment, nothing while the box is busy,
 * never two calls at once, and a stop after three failed calls in a row. The rest is that
 * it asks the job's steps in the browser's order and resumes where it stopped.
 *
 * The job is a fake HTTP server in this process (its route step answers with the real
 * chosenForRung), /proc and the disk are files in a temporary directory, and the places
 * are synthetic: the repository is public.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - the switch read as "anything but false"            -> "does nothing while the switch is off"
 *   - the load gate skipped                               -> "defers without a single call while the box is busy"
 *   - the swap rate never read                            -> "defers when the box starts swapping between two calls"
 *   - the memory gate comparing the wrong way             -> "defers without a single call while the box is busy"
 *   - geocode sent without mode send                      -> "warms one city in the browser's order"
 *   - the failure count never reset by a success          -> "a success in between resets the count"
 *   - the route slice restarted at 0 after a resume       -> "stops after three failed calls in a row and resumes"
 *   - a refused city asked again on the next run          -> "a city the browser refuses is not asked again"
 *   - routing on after sim_lane_off                       -> "geocodes the rest of the pool when the sim lane is off"
 *   - the deadline ignored                                -> "stops at the run's deadline"
 *   - pool_too_large left out of the handled reasons      -> "a city whose answer is too large is parked like a refused one"
 *   - the rung growth written as 1.5                      -> "computes the browser's rungs"
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '../../deploy/sim-cache-prewarm.py');
const KEY = 'test-service-key';

type Json = Record<string, unknown>;
interface Call { step: string; body: Json; auth: string | undefined }
type Answer = (body: Json, index: number) => { status: number; json: Json } | Promise<{ status: number; json: Json }>;

const address = (i: number): [string, number, number] =>
  [`Teststraße ${i + 1}, 10001 Teststadt, Deutschland`, 51.1 + i / 10_000, 7 + i / 7_000];
const poolOf = (n: number) => Array.from({ length: n }, (_, i) => address(i));
const keptOf = (addresses: [string, number, number][]) => addresses.flatMap(([, lat, lon]) => [lat, lon]);
const pointsOf = (flat: number[]): PrewarmPoint[] => {
  const out: PrewarmPoint[] = [];
  for (let i = 0; i < flat.length; i += 2) out.push({ lat: flat[i], lon: flat[i + 1] });
  return out;
};

/** The job as the wrapper sees it when everything works. */
function happy(opts: { cities?: string[]; pool?: number } = {}): Answer {
  const cities = opts.cities ?? ['Teststadt'];
  const size = opts.pool ?? 250;
  return (body) => {
    switch (body.step) {
      case 'plan':
        return { status: 200, json: { job: 'sim_cache_prewarm', ok: true, cities } };
      case 'pool':
        return { status: 200, json: { job: 'sim_cache_prewarm', ok: true, found: size + 3, pool: poolOf(size) } };
      case 'geocode':
        return { status: 200, json: { job: 'sim_cache_prewarm', ok: true, kept: keptOf(body.addresses as [string, number, number][]), dropped: 0 } };
      case 'route': {
        const { chosen, full } = chosenForRung((body.chunks as number[][]).map(pointsOf), body.want as number);
        const from = body.fromSource as number;
        const next = from + (body.sourceCount as number);
        return {
          status: 200,
          json: {
            job: 'sim_cache_prewarm', ok: true, pairs: 10, cached: 0, stored: 10, unavailable: 0,
            sourcesTotal: chosen.length, nextSource: next < chosen.length ? next : null, chosen: chosen.length, full,
          },
        };
      }
      default:
        return { status: 400, json: { ok: false, reason: 'invalid_step' } };
    }
  };
}

interface Edge { url: string; calls: Call[]; maxInFlight: number; close: () => Promise<void> }

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function fakeEdge(answer: Answer): Promise<Edge> {
  const edge = { url: '', calls: [] as Call[], maxInFlight: 0, close: async () => {} };
  let inFlight = 0;
  const server = createServer((req, res) => {
    inFlight += 1;
    edge.maxInFlight = Math.max(edge.maxInFlight, inFlight);
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw) as Json;
      const index = edge.calls.length;
      edge.calls.push({ step: String(body.step), body, auth: req.headers.authorization });
      if (req.url !== '/functions/v1/notify-expiries' || req.method !== 'POST') {
        inFlight -= 1;
        res.writeHead(404).end();
        return;
      }
      // A short wait, so two calls in flight at once would overlap here.
      await new Promise((r) => setTimeout(r, 2));
      const reply = await answer(body, index);
      inFlight -= 1;
      res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  servers.push(server);
  edge.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return edge;
}

interface Box { load?: string; memAvailableKb?: number; swapTotalKb?: number; swapFreeKb?: number }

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

function run(h: ReturnType<typeof host>, args: string[] = ['staging']): Promise<Run> {
  return new Promise((done) => {
    execFile('python3', ['-I', SCRIPT, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        SIM_PREWARM_DEPLOY_DIR: h.deploy,
        SIM_PREWARM_PROC_ROOT: h.proc,
        SIM_PREWARM_STATE_DIR: h.state,
      },
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      done({ code, stdout, stderr });
    });
  });
}

const steps = (edge: Edge) => edge.calls.map((c) => c.step);
const times = (step: string, n: number) => Array.from({ length: n }, () => step);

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

  it('refuses the other environment, an unknown argument, a missing .env and a broken setting', async () => {
    const edge = await fakeEdge(happy());
    const refused: [Record<string, string>, string[]][] = [
      [{ PROJECT_NAME: 'ya-mobility' }, ['staging']],
      [{}, ['production']],
      [{}, ['prod']],
      [{}, []],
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
    const ok = happy();
    const edge = await fakeEdge((body, i) => {
      // The box starts swapping hard while the plan is answered.
      if (body.step === 'plan') writeFileSync(vmstat, swapping(1_000_000_000));
      return ok(body, i);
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
    await new Promise<void>((done) => holder.stdout.once('data', () => done()));
    try {
      const result = await run(h);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/already_running/);
      expect(edge.calls).toEqual([]);
    } finally {
      holder.kill();
    }
  }, 30_000);

  it('stops at the run\'s deadline', async () => {
    const edge = await fakeEdge(happy());
    const result = await run(host(edge.url, { SIM_PREWARM_MAX_RUN_MINUTES: '0' }));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/\bdeadline\b/);
    expect(edge.calls).toEqual([]);
  }, 30_000);
});

describe('sim-cache-prewarm.py: what it does', () => {
  it('warms one city in the browser\'s order, one call at a time, and the next city on the next run', async () => {
    const edge = await fakeEdge(happy({ cities: ['Teststadt', 'Testdorf'], pool: 250 }));
    const h = host(edge.url);
    const first = await run(h);
    expect(first.code, first.stderr).toBe(0);

    // 250 addresses: three chunks of the browser's 100, in batches of 50; one rung (1200),
    // which takes the whole pool; 250 sources in slices of 40.
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 5), ...times('route', 7)]);
    expect(edge.maxInFlight).toBe(1);
    for (const call of edge.calls) expect(call.auth).toBe(`Bearer ${KEY}`);
    for (const call of edge.calls) expect(call.body.job).toBe('sim_cache_prewarm');

    const [plan, pool, ...rest] = edge.calls;
    expect(plan.body).toEqual({ job: 'sim_cache_prewarm', step: 'plan' });
    expect(pool.body).toEqual({ job: 'sim_cache_prewarm', step: 'pool', city: 'Teststadt' });
    const geocodes = rest.filter((c) => c.step === 'geocode');
    const all = poolOf(250);
    expect(geocodes.map((c) => c.body)).toEqual([0, 50, 100, 150, 200].map((at) => ({
      job: 'sim_cache_prewarm', mode: 'send', step: 'geocode', addresses: all.slice(at, at + 50),
    })));
    const chunks = [keptOf(all.slice(0, 100)), keptOf(all.slice(100, 200)), keptOf(all.slice(200, 250))];
    const routes = rest.filter((c) => c.step === 'route');
    expect(routes.map((c) => c.body)).toEqual([0, 40, 80, 120, 160, 200, 240].map((fromSource) => ({
      job: 'sim_cache_prewarm', mode: 'send', step: 'route', chunks, want: 1200, fromSource, sourceCount: 40,
    })));

    // Nothing in the log names a place or an address.
    expect(first.stdout).not.toMatch(/Teststadt|Testdorf|Teststraße|51\.1/);

    // The state holds what the wrapper needs to resume, readable by its owner only.
    expect(statSync(h.state).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(h.state).filter((n) => n.endsWith('.json'))) {
      expect(statSync(join(h.state, name)).mode & 0o777).toBe(0o600);
    }

    // The next run skips the warmed city and takes the next one.
    edge.calls.length = 0;
    const second = await run(h);
    expect(second.code, second.stderr).toBe(0);
    expect(steps(edge).slice(0, 2)).toEqual(['plan', 'pool']);
    expect(edge.calls[1].body.city).toBe('Testdorf');

    // And a run after both: the plan, nothing else.
    edge.calls.length = 0;
    const third = await run(h);
    expect(third.code, third.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan']);
  }, 60_000);

  it('stops after three failed calls in a row and resumes where it stopped', async () => {
    const ok = happy();
    let failing = true;
    const edge = await fakeEdge((body, i) => {
      if (failing && body.step === 'route' && (body.fromSource as number) >= 80) return { status: 200, json: { job: 'sim_cache_prewarm', ok: false, reason: 'sim_unavailable' } };
      return ok(body, i);
    });
    const h = host(edge.url);
    const first = await run(h);
    expect(first.code).toBe(1);
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 5), ...times('route', 5)]);
    expect(edge.calls.filter((c) => c.step === 'route').map((c) => c.body.fromSource)).toEqual([0, 40, 80, 80, 80]);

    failing = false;
    edge.calls.length = 0;
    const second = await run(h);
    expect(second.code, second.stderr).toBe(0);
    expect(steps(edge)).toEqual(['plan', ...times('route', 5)]);
    expect(edge.calls.filter((c) => c.step === 'route').map((c) => c.body.fromSource)).toEqual([80, 120, 160, 200, 240]);
  }, 60_000);

  it('counts an HTTP error and an unreadable answer as failed calls', async () => {
    for (const bad of [
      { status: 500, json: { error: 'boom' } },
      { status: 200, json: { ok: true } },
      { status: 200, json: { ok: true, kept: 'not a list', dropped: 0 } },
    ]) {
      const ok = happy();
      const edge = await fakeEdge((body, i) => (body.step === 'geocode' ? bad : ok(body, i)));
      const result = await run(host(edge.url));
      expect(result.code, JSON.stringify(bad)).toBe(1);
      expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 3)]);
    }
  }, 60_000);

  it('a success in between resets the count', async () => {
    const ok = happy();
    let routeCall = 0;
    const edge = await fakeEdge((body, i) => {
      if (body.step === 'route') {
        routeCall += 1;
        if ([1, 2, 4, 5].includes(routeCall)) return { status: 200, json: { job: 'sim_cache_prewarm', ok: false, reason: 'store_failed' } };
      }
      return ok(body, i);
    });
    const result = await run(host(edge.url));
    expect(result.code, result.stderr).toBe(0);
    expect(edge.calls.filter((c) => c.step === 'route' && c.body.fromSource === 240)).toHaveLength(1);
  }, 60_000);

  it('a city the browser refuses is not asked again until it is due', async () => {
    const ok = happy();
    const edge = await fakeEdge((body, i) => (body.step === 'pool'
      ? { status: 200, json: { job: 'sim_cache_prewarm', ok: false, reason: 'too_few_addresses', found: 12 } }
      : ok(body, i)));
    const h = host(edge.url);
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool']);
    edge.calls.length = 0;
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan']);
  }, 30_000);

  it('a city whose answer is too large is parked like a refused one, and the log names no city', async () => {
    const ok = happy();
    const edge = await fakeEdge((body, i) => (body.step === 'pool'
      ? { status: 200, json: { job: 'sim_cache_prewarm', ok: false, reason: 'pool_too_large' } }
      : ok(body, i)));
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
    const ok = happy();
    const edge = await fakeEdge((body, i) => (busy && body.step === 'pool'
      ? { status: 200, json: { job: 'sim_cache_prewarm', ok: false, reason: 'pool_unavailable' } }
      : ok(body, i)));
    const h = host(edge.url);
    expect((await run(h)).code).toBe(0);
    expect(steps(edge)).toEqual(['plan', 'pool']);
    busy = false;
    edge.calls.length = 0;
    expect((await run(h)).code).toBe(0);
    expect(steps(edge).slice(0, 3)).toEqual(['plan', 'pool', 'geocode']);
  }, 30_000);

  it('geocodes the rest of the pool when the sim lane is off, routes nothing more, and routes on a later run', async () => {
    const ok = happy({ pool: 1500 });
    let laneOff = true;
    const edge = await fakeEdge((body, i) => (laneOff && body.step === 'route'
      ? { status: 200, json: { job: 'sim_cache_prewarm', ok: false, reason: 'sim_lane_off' } }
      : ok(body, i)));
    const h = host(edge.url);
    const first = await run(h);
    expect(first.code, first.stderr).toBe(0);
    // The first rung (1200) needs twelve chunks; then one refused route; then the other three chunks.
    expect(steps(edge)).toEqual(['plan', 'pool', ...times('geocode', 24), 'route', ...times('geocode', 6)]);

    laneOff = false;
    edge.calls.length = 0;
    const second = await run(h);
    expect(second.code, second.stderr).toBe(0);
    // Rung 1200 (12 whole chunks, 30 slices), then rung 2000, which takes all 1500 (38 slices).
    const routes = edge.calls.filter((c) => c.step === 'route');
    expect(steps(edge)).toEqual(['plan', ...times('route', 68)]);
    expect(routes.slice(0, 30).every((c) => c.body.want === 1200)).toBe(true);
    expect(routes.slice(30).every((c) => c.body.want === 2000)).toBe(true);
    expect((routes[0].body.chunks as unknown[]).length).toBe(15);
  }, 60_000);

  it('stops the run when the shared cache is off', async () => {
    const ok = happy();
    const edge = await fakeEdge((body, i) => (body.step === 'geocode'
      ? { status: 200, json: { job: 'sim_cache_prewarm', ok: false, reason: 'cache_off' } }
      : ok(body, i)));
    const result = await run(host(edge.url));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/cache_off/);
    expect(steps(edge)).toEqual(['plan', 'pool', 'geocode']);
  }, 30_000);
});

describe('sim-cache-prewarm.py: the browser\'s rungs', () => {
  it('computes the browser\'s rungs', () => {
    const sizes = [1, 300, 1199, 1200, 1201, 2000, 2001, 5000, 13_000, 60_000];
    const python = spawnSync('python3', ['-I', SCRIPT, '--rungs', ...sizes.map(String)], { encoding: 'utf8' });
    if (python.error) throw new Error(`python3 could not be started: ${python.error.message}`);
    expect(python.status, python.stderr).toBe(0);
    expect(JSON.parse(python.stdout)).toEqual(sizes.map((n) => rungsUpTo(n)));
  });
});
