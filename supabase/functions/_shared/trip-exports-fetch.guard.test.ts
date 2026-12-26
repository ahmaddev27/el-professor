/**
 * The guard of `trip-exports-fetch`, read from its source. The repository has
 * no harness that runs a session function against a database, so this test
 * fails when the session's company or the notes right is taken out, when the
 * body could name the company, or when the router entry changes.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const entry = read('../trip-exports-fetch/index.ts');
const main = read('../main/index.ts');
const delivery = read('./trip-exports-delivery.ts');
/** The source without its comments, so a check cannot be satisfied by a sentence about it. */
const code = entry.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('trip-exports-fetch, the guard', () => {
  it('takes the company from the session and refuses a caller without one', () => {
    expect(code).toMatch(/asCaller\.rpc\('get_active_company_id'\)/);
    expect(code).toMatch(/const companyId = company\.data as string \| null\n\s*if \(!companyId\) return respond\(\{ ok: false, reason: 'not_authorized' \}, 403\)/);
    expect(code).toMatch(/if \(company\.error\) return respond\(\{ ok: false, reason: 'not_authorized' \}, 401\)/);
  });

  it('asks the notes page with the edit right, and only a literal true admits', () => {
    expect(code).toMatch(/asCaller\.rpc\('current_role_permits', \{ p_page: 'notes', p_need_edit: true \}\)/);
    expect(code).toMatch(/if \(permitted\.error \|\| permitted\.data !== true\) \{\n\s*return respond\(\{ ok: false, reason: 'not_authorized' \}, 403\)/);
  });

  it('runs the fetch only after both checks, for the session company, and never reads the body', () => {
    const fetchAt = code.indexOf('runTripExportsOnDemand(admin, companyId)');
    expect(fetchAt).toBeGreaterThan(code.indexOf("rpc('get_active_company_id')"));
    expect(fetchAt).toBeGreaterThan(code.indexOf("rpc('current_role_permits'"));
    expect(code.match(/runTripExportsOnDemand\(/g)).toHaveLength(1);
    expect(code).not.toMatch(/req\.(json|text|formData|arrayBuffer|body)\b/);
    expect(code).toMatch(/headers: \{ Authorization: authorization \}/);
  });

  it('imports the delivery statically, so its boot clock starts with the worker', () => {
    expect(code).toContain("import { runTripExportsOnDemand } from '../_shared/trip-exports-delivery.ts'");
    expect(code).not.toMatch(/await import\(/);
  });

  it('is a session function: in FUNCTION_ENV with the seal key and endpoint, without the pepper, not public', () => {
    expect(main).toContain(
      "['trip-exports-fetch', [...BASE_ENV, ...SERVICE_ENV, 'PARTNER_SEAL_KEY', 'PARTNER_REIDEY_BASE_URL']],",
    );
    const publicLine = main.match(/const PUBLIC_FUNCTIONS = new Set<string>\(\[([^\]]*)\]\)/);
    expect(publicLine?.[1]).not.toContain('trip-exports-fetch');
  });

  it('logs the door under its own name, never as the cron', () => {
    const start = delivery.indexOf('export async function runTripExportsOnDemand');
    const body = delivery.slice(start, delivery.indexOf('\n}\n', start));
    expect(body).not.toMatch(/\bFN\b/);
    expect(body).toContain('runClaimed(admin, companyId, token, work, ON_DEMAND_FN)');
    expect(body).toContain('runCompany(ctx, companyId, cursor, pagesAllowed, ON_DEMAND_FN)');
    expect(body).toContain("fn: ON_DEMAND_FN, step: 'fetch'");
    expect(delivery).toContain("const ON_DEMAND_FN = 'trip-exports-fetch';");
    expect(code).toContain("const FN = 'trip-exports-fetch'");
  });
});
