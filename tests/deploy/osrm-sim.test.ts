/**
 * The sim-lane routing container and its wiring, pinned as text.
 *
 * osrm-sim is a second, LOCAL OSRM off the same NRW map as `osrm`, reached only
 * by the travel-route function on its `sim` lane, with a per-cell fall back to
 * the shared gateway. It carries the same safety argument as `osrm` (no
 * credential, no data path, no host port, hardened, pinned, OFF by profile), and
 * it must travel together with OSRM_SIM_ORIGIN: deploy.sh refuses one without the
 * other, both ways, or a sim route would dial a dead name, wait the timeout and
 * fall back - slower than naming no origin at all.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SIM_ROUTE_ENGINE_ID } from '../../supabase/functions/_shared/sim-route-cache-core';
import {
  MAX_SIM_PAIRS_PER_CALL,
  ROUTE_LANES,
  TABLE_DESTINATIONS_PER_CALL,
  routePairsWithFallback,
} from '../../supabase/functions/_shared/travel-route-core';

const repoFile = (path: string) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const code = (text: string) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

const compose = repoFile('deploy/docker-compose.yml');
const deployCode = code(repoFile('deploy/deploy.sh'));
const router = repoFile('supabase/functions/main/index.ts');
const fn = repoFile('supabase/functions/travel-route/index.ts');

/** One service's block, from its key to the next two-space key or section banner. */
function serviceBlock(name: string): string {
  const start = compose.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`docker-compose.yml has no ${name} service`);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}(# \u2500\u2500 |# --- |[a-z][a-z-]*:\n)/);
  return code(next < 0 ? rest : rest.slice(0, next + 1));
}

function listUnder(block: string, key: string): string[] {
  const start = block.indexOf(`\n    ${key}:\n`);
  if (start < 0) return [];
  const rest = block.slice(start + 1).split('\n').slice(1);
  const items: string[] = [];
  for (const line of rest) {
    const item = /^ {6}- (.+)$/.exec(line);
    if (!item) break;
    items.push(item[1]);
  }
  return items;
}

const simOsrm = serviceBlock('osrm-sim');
const functionsBlock = serviceBlock('functions');
const IMAGE_LINE = /^ {4}image: (ghcr\.io\/project-osrm\/osrm-backend:v\d+\.\d+\.\d+-debian@sha256:[0-9a-f]{64})$/m;

describe('osrm-sim holds no credential and reaches no data path', () => {
  it('has no environment, secret or env file at all', () => {
    expect(simOsrm).not.toMatch(/^\s+environment:/m);
    expect(simOsrm).not.toMatch(/^\s+env_file:/m);
    expect(simOsrm).not.toMatch(/JWT|SERVICE_ROLE|ANON_KEY|DATABASE|POSTGRES|PGPASSWORD|SECRET|PEPPER|SMTP|PASSWORD|TOKEN/i);
  });

  it('mounts exactly one volume, the map, read-only', () => {
    expect(listUnder(simOsrm, 'volumes')).toEqual(['osrm-data:/data:ro']);
    expect(simOsrm).not.toMatch(/\.\//);
  });

  it('publishes no host port', () => {
    expect(simOsrm).not.toMatch(/^\s+ports:/m);
    expect(simOsrm).toMatch(/expose:\s*\n\s+- '5000'/);
  });

  it('is on our network only, and waits for nothing', () => {
    expect(simOsrm).not.toMatch(/ridy/);
    expect(simOsrm).not.toMatch(/^\s+networks:/m);
    expect(simOsrm).not.toMatch(/depends_on/);
  });

  it('is hardened and capped', () => {
    expect(simOsrm).toMatch(/read_only: true/);
    expect(simOsrm).toMatch(/user: '10001:10001'/);
    expect(simOsrm).toMatch(/cap_drop: \[ALL\]/);
    expect(simOsrm).toMatch(/no-new-privileges:true/);
    expect(simOsrm).toMatch(/tmpfs:/);
    expect(simOsrm).toMatch(/limits: \{ memory: '\$\{OSRM_SIM_MEM_LIMIT:-\d+G\}', pids: \d+ \}/);
    expect(simOsrm).not.toMatch(/^\s+pids_limit:/m);
  });

  it('is OFF unless its own profile is named', () => {
    expect(simOsrm).toMatch(/profiles: \[osrm-sim\]/);
  });

  it('is pinned by digest, to a release, and is not built here', () => {
    expect(simOsrm).toMatch(IMAGE_LINE);
    expect(simOsrm).not.toMatch(/^\s+build:/m);
  });
});

describe('the sim lane is wired end to end', () => {
  it('passes OSRM_SIM_ORIGIN to the functions worker (a URL, not a secret)', () => {
    expect(functionsBlock).toMatch(/OSRM_SIM_ORIGIN: \$\{OSRM_SIM_ORIGIN:-\}/);
  });

  it('the router lets the travel-route worker see OSRM_SIM_ORIGIN', () => {
    expect(router).toMatch(/\['travel-route', \[\.\.\.BASE_ENV, \.\.\.SERVICE_ENV, 'OSRM_SIM_ORIGIN'\]\]/);
  });

  it('the function reads OSRM_SIM_ORIGIN and falls back per cell', () => {
    expect(fn).toMatch(/OSRM_SIM_ORIGIN/);
    expect(fn).toMatch(/routePairsWithFallback/);
  });

  it('asks osrm-sim with /table on the sim lane, and the gateway only ever with /route (19.12.2026)', () => {
    // The table path is chosen only for the sim engine; the fallback base is the gateway, asked per pair.
    expect(fn).toMatch(/primary: useSim \? 'table' : 'route'/);
    expect(fn).toMatch(/baseUrl: useSim \? OSRM_SIM_ORIGIN : OSRM_ORIGIN/);
    expect(fn).toMatch(/fallbackBaseUrl: useSim \? OSRM_ORIGIN : undefined/);
    expect(fn).toMatch(/max_pairs: maxPairsAfter\(parsed\.lane, SIM_ENABLED, outcome\.fallbackAsked\)/);
  });

  it('osrm-sim takes a table as wide as one request asks for: one source and TABLE_DESTINATIONS_PER_CALL destinations', () => {
    const flag = /^\s+- --max-table-size=(\d+)$/m.exec(simOsrm);
    expect(flag).not.toBeNull();
    const size = Number(flag?.[1]);
    // osrm-routed refuses a table whose sources x destinations exceed the flag squared (TooBig).
    expect(size * size).toBeGreaterThanOrEqual(1 * TABLE_DESTINATIONS_PER_CALL);
    // A request asks 1 + TABLE_DESTINATIONS_PER_CALL coordinates; keep it within the flag too, so a
    // later engine that counts coordinates rather than cells still answers.
    expect(size).toBeGreaterThanOrEqual(1 + TABLE_DESTINATIONS_PER_CALL);
    // And a call may carry no more pairs than the core lets the sim lane take.
    expect(MAX_SIM_PAIRS_PER_CALL).toBe(2000);
  });

  it('the lane vocabulary and the fallback router come from the core', () => {
    expect(ROUTE_LANES).toContain('sim');
    expect(typeof routePairsWithFallback).toBe('function');
  });
});

describe('deploy.sh guards the origin and the profile together', () => {
  it('knows the osrm-sim profile', () => {
    expect(deployCode).toMatch(/osrm-sim\) has_sim_osrm=yes/);
  });

  it('refuses an origin without the profile and a profile without the origin', () => {
    expect(deployCode).toMatch(/osrm_sim_env_problem\(\)/);
    expect(deployCode).toMatch(/osrm_sim_problem=/);
  });
});

describe('the shared route cache is tied to the engine it measures (19.12.2026)', () => {
  it('SIM_ROUTE_ENGINE_ID is the osrm-sim image and the map path of the compose service', () => {
    const image = /^\s+image:\s*(\S+)/m.exec(simOsrm)?.[1];
    const map = /(\/data\/current\/map\.osrm)/.exec(simOsrm)?.[1];
    expect(image).toBeTruthy();
    expect(map).toBeTruthy();
    expect(SIM_ROUTE_ENGINE_ID).toBe(`${image}|${map}`);
  });

  it('the function reaches the database only through the sim cache helper, on the sim lane', () => {
    expect(fn).not.toMatch(/Deno\.env\.get\('SUPABASE_SERVICE/);
    expect(fn).toMatch(/useSim\s*\?\s*await routeSimWithCache/);
    expect(fn).toMatch(/: \{ \.\.\.\(await route\(parsed\.pairs\)\), cached: 0, afterResponse: null \}/);
  });

  it('the cache helper names only the four cache RPCs', () => {
    const helper = repoFile('supabase/functions/_shared/sim-cache-rpc.ts');
    const flows = repoFile('supabase/functions/_shared/sim-route-cache-flow.ts') + repoFile('supabase/functions/_shared/sim-geocode-cache.ts');
    expect(helper).not.toMatch(/\.from\(/);
    expect([...flows.matchAll(/'(sim_[a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual(
      ['sim_geocode_lookup', 'sim_geocode_store', 'sim_route_legs_lookup', 'sim_route_legs_store'],
    );
  });
});
