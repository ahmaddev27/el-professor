#!/usr/bin/env node
/**
 * Identity proof for "Fahrten simulieren: no seed on the screen, a fresh seed
 * for every run" (01.12.2026). It follows #421's look-only proof, which is left
 * untouched.
 *
 *   node design-harness/identity-simrides-seed-hidden.mjs [baseRef=1bd45e8] [--mutate]
 *
 * OLD is `git show <base>:<file>`, NEW is the working tree. For each logic block
 * the DECLARED edits below are applied to the OLD text (each must match exactly
 * once, so a stale declaration fails) and the result must be a substring of the
 * new file: everything outside the declared, deliberate changes is therefore
 * byte-identical. Every expression the old markup evaluated must still be in the
 * new file, except the ones listed as REMOVED with their reason.
 * --mutate changes one character in a copy of NEW and must fail.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const base = args.find(a => !a.startsWith('--')) ?? '1bd45e8';
const mutate = args.includes('--mutate');
const norm = s => s.replace(/\s+/g, ' ').trim();
const old = f => execFileSync('git', ['show', `${base}:${f}`], { encoding: 'utf8' });
const now = f => readFileSync(f, 'utf8');

const PANEL = 'src/components/simulatedRides/SimulationSettingsPanel.tsx';
const PAGE = 'src/pages/SimulatedRidesPage.tsx';

const between = (text, from, to) => {
  const a = text.indexOf(from);
  const b = text.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`block markers not found: ${from} .. ${to}`);
  return text.slice(a, b + to.length);
};

// [old text, new text, reason]: the deliberate changes to a logic block.
const PANEL_PROPS_EDITS = [
  ['  /** The month chosen on the page, for the rate preview. */\n  period: { year: number; month: number } | null;\n', '',
    'the month preview no longer reads a stored seed, so the panel needs no period'],
];
const PANEL_LOGIC_EDITS = [
  ['saving, period, suggestedSeed, onSave }', 'saving, suggestedSeed, onSave }', 'period prop removed with its only reader'],
  [`    if (!period) return null;
    const rate = resolveShareRate(s, { ...period, day: 1 });
    return t('simrides.settings.preview.month', { percent: rate.ratePercent, month: \`\${String(period.month).padStart(2, '0')}/\${period.year}\` });
  }, [parsed, period, t]);`,
  `    // A random month draws its rate per run from the run's seed, so no rate is promised here.
    return t('simrides.settings.preview.monthRandom');
  }, [parsed, t]);`, 'a random month promised a percentage computed from the stored seed; every run draws its own now'],
];
const PAGE_LOGIC_EDITS = [
  ['  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 2_000_000_000));',
    "  // Offered to the settings panel when a company first switches to a random share; a run draws its own.\n  const [suggestedSeed] = useState(() => drawRunSeed());",
    'the typed per-run seed is gone; the panel is offered a crypto draw for the first switch to random'],
  ['        ...period, seed, tenantId: companyId,', '        ...period, seed: drawRunSeed(), tenantId: companyId,',
    'each Generate click draws its own run seed'],
];

const apply = (text, edits) => {
  let out = text;
  for (const [from, to, why] of edits) {
    if (out.split(from).length !== 2) throw new Error(`declared edit does not match exactly once (${why}): ${from.slice(0, 60)}`);
    out = out.replace(from, () => to);
  }
  return out;
};

const checks = [
  { file: PANEL, kind: 'props', block: o => o.slice(o.indexOf('export interface SimulationSettingsPanelProps'), o.indexOf('export function SimulationSettingsPanel')), edits: PANEL_PROPS_EDITS },
  { file: PANEL, kind: 'logic', block: o => between(o, 'export function SimulationSettingsPanel', 'onSave({ shareSetting: parsed.shareSetting, returnToBase: draft.returnToBase });\n  };'), edits: PANEL_LOGIC_EDITS },
  { file: PAGE, kind: 'logic', block: o => o.slice(o.indexOf('export default function SimulatedRidesPage'), o.indexOf('  return (\n    <div className="grid grid-cols-1 gap-5 font-ui">')), edits: PAGE_LOGIC_EDITS },
];

const EXPRESSIONS = {
  [PANEL]: [
    'onClick={save}', 'disabled={disabled}', 'value={draft.mode}', 'value={draft.percent}', 'value={draft.scope}',
    "onChange={e => set({ mode: e.target.value as SettingsDraftMode, seed: e.target.value === 'random' && !draft.seed ? String(suggestedSeed) : draft.seed })}",
    'onChange={e => set({ percent: Number(e.target.value) as SharePercent })}',
    'onChange={e => set({ scope: e.target.value as ShareScope })}',
    'checked={draft.returnToBase}', 'onChange={e => set({ returnToBase: e.target.checked })}',
    '{SHARE_PERCENT_CHOICES.map(p => <option key={p} value={p}>{`${p} %`}</option>)}',
    '{loadFailed ? <Alert tone="critical" title={t(\'simrides.settings.loadFailed\')} /> : null}',
    '{!canEdit ? <p className="text-sm text-fg-muted">{t(\'simrides.settings.adminOnly\')}</p> : null}',
    '{canEdit ? (', "{saving ? t('simrides.settings.saving') : t('simrides.settings.save')}",
    "{preview ?? t('simrides.settings.preview.none')}", "{draft.mode === 'fixed' ? (", "{draft.mode === 'random' ? (",
    "t('simrides.settings.title')", "t('simrides.settings.description')",
  ],
  [PAGE]: [
    '<SimulationSettingsPanel settings={simulationSettings} loadFailed={simulationSettingsFailed}',
    'canEdit={canEditSimulationSettings} saving={savingSimulationSettings}',
    'onSave={values => { void saveSettings(values); }} />',
    '<Button onClick={generateCalendar} disabled={!ready} loading={busy}>',
    'onChange={e => setMonthKey(e.target.value)} disabled={busy}', 'onChange={e => setCity(e.target.value)} disabled={busy}',
    'onChange={() => setCarIds(list => toggled(list, car.id))}',
    'onChange={patch => setForm(current => ({ ...current, ...patch }))}',
    'onChange={e => setAllowEstimate(e.target.checked)}', '{routingFailed ? (', '{error ? <Alert tone="critical">{error}</Alert> : null}',
  ],
};

// Deliberately removed from the screen, each with its reason; they must be gone.
const REMOVED = {
  [PANEL]: [
    ['value={draft.seed}', 'the company seed field is hidden: a random share draws from the run seed'],
    ['onChange={e => set({ seed: e.target.value })}', 'the seed field is gone'],
    ["error={problem === 'seed_invalid' ? t('simrides.settings.seedInvalid'", 'its error went with the field; a refusal Alert replaces it'],
    ['<details', 'the Advanced disclosure that held the seed holds nothing now'],
  ],
  [PAGE]: [
    ['onChange={e => setSeed(Math.max(0, Math.floor(Number(e.target.value)) || 0))}', 'the per-run seed input is gone'],
    ["t('simrides.field.advanced')", 'the per-run Advanced disclosure is gone (CalendarSettings keeps its own, unrelated one)'],
    ['setSeed(', 'there is no typed seed state'],
  ],
};
// A PAGE `<details` stays only inside CalendarSettings, so the page itself has none.

let failed = 0;
for (const file of [PANEL, PAGE]) {
  const o = old(file);
  let n = now(file);
  if (mutate) n = n.replace('setProblem(null);', 'setProblem(undefined);').replace('const ready = canWrite &&', 'const ready = canWrite ||');
  const nn = norm(n);
  for (const c of checks.filter(c => c.file === file)) {
    const expected = apply(c.block(o), c.edits);
    const ok = n.includes(expected);
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${file}: old ${c.kind} block + ${c.edits.length} declared edit(s) is a substring of the new file`);
    for (const [, , why] of c.edits) console.log(`       declared: ${why}`);
    if (!ok) failed += 1;
  }
  for (const e of EXPRESSIONS[file]) {
    if (!norm(o).includes(norm(e))) { console.log(`SKIP ${file}: not in the old file: ${e}`); continue; }
    if (!nn.includes(norm(e))) { console.log(`FAIL ${file}: missing in the new file: ${e}`); failed += 1; }
  }
  console.log(`OK   ${file}: ${EXPRESSIONS[file].length} expressions checked`);
  for (const [text, why] of REMOVED[file]) {
    const wasThere = norm(o).includes(norm(text));
    const gone = !nn.includes(norm(text));
    console.log(`${wasThere && gone ? 'OK  ' : 'FAIL'} ${file}: removed on purpose (${why}): ${text}`);
    if (!(wasThere && gone)) failed += 1;
  }
}

// ── Layout (owner, 01.12.2026): class changes and wrapper divs only ───────────
const CAL = 'src/components/simulatedRides/CalendarSettings.tsx';
const CAL_EDITS = [
  ['<legend className="mb-1 text-[13px] font-medium text-fg-muted">{t(\'simrides.cal.cancellation.title\')}</legend>\n        <Check',
   '<legend className="mb-1 text-[13px] font-medium text-fg-muted">{t(\'simrides.cal.cancellation.title\')}</legend>\n        <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">\n        <Check',
   'cancellation: the switch and the fee get a wrapper grid, side by side from sm (opening div)'],
  ['</Field>\n        </div>\n      </fieldset>', '</Field>\n        </div>\n        </div>\n      </fieldset>', 'cancellation wrapper closes'],
  ['<div className="max-w-xs">', '<div className="min-w-0 max-w-xs">', 'the fee keeps its cap and gains min-w-0'],
  ['<div className="mt-3 grid max-w-xs grid-cols-1 gap-3">', '<div className="mt-3 grid grid-cols-1 items-start gap-4 sm:grid-cols-2 lg:grid-cols-3">', 'Advanced: the 20rem cap leaves the wrapper; 1 / 2 / 3 columns, aligned at the top'],
  ["<Field label={t('simrides.cal.timeZone')}", "<Field className=\"min-w-0\" label={t('simrides.cal.timeZone')}", 'min-w-0 on the field'],
  ["<Field label={t('simrides.cal.dayStart')}", "<Field className=\"min-w-0\" label={t('simrides.cal.dayStart')}", 'min-w-0 on the field'],
  ["<Field label={t('simrides.cal.shifts')}", "<Field className=\"min-w-0 sm:col-span-2 lg:col-span-1\" label={t('simrides.cal.shifts')}", 'shifts spans both columns at sm so the two margins stay a pair at sm and lg'],
  ["<Field label={t('simrides.cal.marginSeconds')}", "<Field className=\"min-w-0\" label={t('simrides.cal.marginSeconds')}", 'min-w-0 on the field'],
  ["<Field label={t('simrides.cal.marginPercent')}", "<Field className=\"min-w-0\" label={t('simrides.cal.marginPercent')}", 'min-w-0 on the field'],
];
// Page markup: the cars list, declared; the page's handlers are in EXPRESSIONS above.
const PAGE_LAYOUT = [
  ['m-0 grid min-w-0 grid-cols-1 gap-x-4 gap-y-2 border-0 p-0 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4', 'cars list: 1 / 2 / 3 / 4 columns'],
  ['<label key={car.id} className="flex min-w-0 cursor-pointer items-start gap-3 text-sm text-fg">', 'a car cell may shrink'],
  ['<span className="min-w-0 break-words">{car.plate}</span>', 'a long plate wraps inside its cell'],
];
const PANEL_LAYOUT = [
  ['<div className="grid grid-cols-1 gap-4 sm:max-w-2xl sm:grid-cols-2">', 'company settings row: 2 columns from sm, capped, no empty cell'],
];

let layoutFailed = 0;
{
  const o = norm(old(CAL));
  let n = norm(now(CAL));
  if (mutate) n = n.replace('items-start gap-4', 'gap-4');
  // Every handler and expression of the old markup, extracted by pattern, must be in the new file verbatim.
  const pieces = [...o.matchAll(/(onChange=\{[^}]*(?:\{[^}]*\}[^}]*)*\}|checked=\{[^}]*\}|disabled=\{[^}]*\}|value=\{[^}]*\}|error\('[A-Za-z]+'\)|t\('[A-Za-z.]+'\))/g)].map(m => m[1]);
  const missing = pieces.filter(x => !n.includes(x));
  console.log(`${missing.length === 0 ? 'OK  ' : 'FAIL'} ${CAL}: ${pieces.length} handlers / values / errors / t(...) calls of the old file are in the new one`);
  missing.forEach(x => console.log(`FAIL missing: ${x}`));
  layoutFailed += missing.length;
  let expected = o;
  for (const [from, to, why] of CAL_EDITS) {
    const f = norm(from);
    if (expected.split(f).length < 2) { console.log(`FAIL ${CAL}: declared edit not found (${why})`); layoutFailed += 1; continue; }
    expected = expected.split(f).join(norm(to));
    console.log(`       declared: ${why}`);
  }
  const same = expected === n;
  console.log(`${same ? 'OK  ' : 'FAIL'} ${CAL}: the old file plus the declared class / wrapper edits equals the new file (whitespace-normalised)`);
  if (!same) layoutFailed += 1;
}
for (const [file, list] of [[PAGE, PAGE_LAYOUT], [PANEL, PANEL_LAYOUT]]) {
  const n = norm(now(file));
  for (const [text, why] of list) {
    const ok = n.includes(norm(text));
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${file}: declared layout change present (${why})`);
    if (!ok) layoutFailed += 1;
  }
}
failed += layoutFailed;
console.log(failed === 0 ? 'IDENTICAL outside the declared changes' : `${failed} FAILURE(S)`);
process.exit(failed === 0 ? 0 : 1);
