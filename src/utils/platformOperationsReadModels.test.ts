import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isFailure, isGap } from '../../supabase/functions/_shared/uber-pull-core';
import { UBER_HISTORY_STATES } from '../lib/platformOperations';

/**
 * The operations read models (20261203120000) judge a morning pull run in SQL,
 * and the job that writes those runs judges them in TypeScript
 * (`uber-pull-core.ts`: `isFailure`, `isGap`). The panel's "Uber-Abruf mit
 * Lücken" card counts what the SQL calls a failure or a gap, so the two must
 * call the same outcomes by the same name, or the platform sees a healthy
 * company the job itself reports as failing (or the reverse).
 *
 * This file reads the migration's three lists out of its text and asks both
 * sides about every outcome `uber_pull_runs_outcome_check` allows, a crash
 * (NULL) and a code nobody knows yet. Each comparison carries a mutation
 * control: the same check run over the migration with one value moved must
 * fail, so the check cannot pass by reading nothing.
 */

const ROOT = new URL('../../', import.meta.url);
const MIGRATIONS = fileURLToPath(new URL('supabase/migrations/', ROOT));
const MODELS = '20261203120000_platform_operations_read_models.sql';

const read = (file: string): string => readFileSync(MIGRATIONS + file, 'utf8');
const quoted = (list: string): string[] => [...list.matchAll(/'([a-z_]+)'/g)].map(match => match[1]);

/** The newest CHECK on a run's outcome, from the migrations in filename order. */
function outcomeDomain(): string[] {
  const check = /CONSTRAINT\s+uber_pull_runs_outcome_check\s+CHECK\s*\(\s*outcome IS NULL OR outcome IN \(([^)]*)\)/g;
  let domain: string[] = [];
  for (const file of readdirSync(MIGRATIONS).filter(name => name.endsWith('.sql')).sort()) {
    for (const match of read(file).matchAll(check)) domain = quoted(match[1]);
  }
  return domain;
}

interface SqlRule {
  notFailed: string[];
  gap: string;
  success: string[];
}

/** The three lists, or an error naming the one the text no longer holds. */
function sqlRule(sql: string): SqlRule {
  const failed = /WHERE l\.outcome IS NULL\s+OR l\.outcome NOT IN \(([^)]*)\)\)::integer AS days_failed/.exec(sql);
  const gap = /count\(\*\) FILTER \(WHERE l\.outcome = '([a-z_]+)'\)::integer AS days_with_gap/.exec(sql);
  const success = /WHERE r\.pass = 'daily'\s+AND r\.outcome IN \(([^)]*)\)/.exec(sql);
  if (!failed) throw new Error('days_failed: the failure list was not found');
  if (!gap) throw new Error('days_with_gap: the gap value was not found');
  if (!success) throw new Error('last_success_day: the success list was not found');
  return { notFailed: quoted(failed[1]), gap: gap[1], success: quoted(success[1]) };
}

/** Every outcome on which the SQL and uber-pull-core disagree, with the question asked. */
function disagreements(sql: string): string[] {
  const rule = sqlRule(sql);
  const outcomes: (string | null)[] = [...outcomeDomain(), null, 'a_code_nobody_knows'];
  const out: string[] = [];
  for (const outcome of outcomes) {
    const sqlFailed = outcome === null || !rule.notFailed.includes(outcome);
    const sqlGap = outcome === rule.gap;
    const sqlSuccess = outcome !== null && rule.success.includes(outcome);
    const coreSuccess = !isFailure(outcome) && !isGap(outcome);
    if (sqlFailed !== isFailure(outcome)) out.push(`failure ${String(outcome)}`);
    if (sqlGap !== isGap(outcome)) out.push(`gap ${String(outcome)}`);
    if (sqlSuccess !== coreSuccess) out.push(`success ${String(outcome)}`);
  }
  return out;
}

describe('the read models judge a pull run as the job does', () => {
  const sql = read(MODELS);

  it('reads a domain: the CHECK names sixteen outcomes', () => {
    expect(outcomeDomain()).toHaveLength(16);
    expect(outcomeDomain()).toContain('imported_with_gap');
  });

  it('agrees with isFailure, isGap and their complement on every outcome, a crash and an unknown code', () => {
    expect(disagreements(sql)).toEqual([]);
  });

  it('control: a success dropped from the failure list is caught', () => {
    const mutated = sql.replace(
      "OR l.outcome NOT IN ('imported', 'unchanged', 'nothing_to_import', 'imported_with_gap')",
      "OR l.outcome NOT IN ('imported', 'nothing_to_import', 'imported_with_gap')");
    expect(mutated).not.toBe(sql);
    expect(disagreements(mutated)).toEqual(['failure unchanged']);
  });

  it('control: a gap counted as a success is caught', () => {
    const mutated = sql.replace(
      "AND r.outcome IN ('imported', 'unchanged', 'nothing_to_import')",
      "AND r.outcome IN ('imported', 'unchanged', 'nothing_to_import', 'imported_with_gap')");
    expect(mutated).not.toBe(sql);
    expect(disagreements(mutated)).toEqual(['success imported_with_gap']);
  });

  it('control: a list the text no longer holds fails loudly rather than agreeing', () => {
    expect(() => disagreements(sql.replace('AS days_with_gap', 'AS gap_days'))).toThrow(/days_with_gap/);
  });
});

describe('the history phases the screen names are the statement\'s', () => {
  const phases = (sql: string): string[] => {
    const match = /CASE WHEN f\.measured_at IS NULL THEN ([\s\S]*?) END\s+AS state/.exec(sql);
    if (!match) throw new Error('the history statement\'s state CASE was not found');
    return quoted(match[0]);
  };

  it('names exactly measure, stage, wait_approval and apply', () => {
    expect(phases(read(MODELS))).toEqual([...UBER_HISTORY_STATES]);
  });

  it('control: a fifth phase in the statement is caught', () => {
    const mutated = read(MODELS).replace("ELSE 'apply' END                AS state",
      "WHEN false THEN 'paused' ELSE 'apply' END                AS state");
    expect(phases(mutated)).not.toEqual([...UBER_HISTORY_STATES]);
  });
});
