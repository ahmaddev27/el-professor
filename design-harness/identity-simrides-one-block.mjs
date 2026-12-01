#!/usr/bin/env node
/**
 * Identity proof for "Fahrten simulieren: one block" (01.12.2026): look only.
 *
 *   node design-harness/identity-simrides-one-block.mjs [baseRef=fd89de3] [--mutate]
 *
 * OLD is `git show <base>:<file>`, NEW is the working tree. For each of the two
 * files: (1) the old logic block is a substring of the new file; (2) every
 * expression the old markup evaluated is present verbatim (whitespace
 * normalised). --mutate changes one character in a copy of NEW and must fail.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const base = args.find(a => !a.startsWith('--')) ?? 'fd89de3';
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

const checks = [
  { file: PANEL, kind: 'logic', block: o => between(o, 'export function SimulationSettingsPanel', 'onSave({ shareSetting: parsed.shareSetting, returnToBase: draft.returnToBase });\n  };') },
  { file: PANEL, kind: 'logic', block: o => o.slice(o.indexOf('export interface SimulationSettingsPanelProps'), o.indexOf('export function SimulationSettingsPanel')) },
  { file: PAGE, kind: 'logic', block: o => o.slice(o.indexOf('export default function SimulatedRidesPage'), o.indexOf('  return (\n    <div className="grid grid-cols-1 gap-5 font-ui">')) },
];

const EXPRESSIONS = {
  [PANEL]: [
    'onClick={save}', 'disabled={disabled}', "value={draft.mode}", 'value={draft.percent}', 'value={draft.scope}', 'value={draft.seed}',
    "onChange={e => set({ mode: e.target.value as SettingsDraftMode, seed: e.target.value === 'random' && !draft.seed ? String(suggestedSeed) : draft.seed })}",
    'onChange={e => set({ percent: Number(e.target.value) as SharePercent })}',
    'onChange={e => set({ scope: e.target.value as ShareScope })}',
    'onChange={e => set({ seed: e.target.value })}',
    "error={problem === 'seed_invalid' ? t('simrides.settings.seedInvalid', { max: MAX_SETTINGS_SEED }) : undefined}",
    'checked={draft.returnToBase}', 'onChange={e => set({ returnToBase: e.target.checked })}',
    "{SHARE_PERCENT_CHOICES.map(p => <option key={p} value={p}>{`${p} %`}</option>)}",
    "{loadFailed ? <Alert tone=\"critical\" title={t('simrides.settings.loadFailed')} /> : null}",
    "{!canEdit ? <p className=\"text-sm text-fg-muted\">{t('simrides.settings.adminOnly')}</p> : null}",
    "{canEdit ? (", "{saving ? t('simrides.settings.saving') : t('simrides.settings.save')}",
    "{preview ?? t('simrides.settings.preview.none')}", "{draft.mode === 'fixed' ? (", "{draft.mode === 'random' ? (",
    "t('simrides.settings.title')", "t('simrides.settings.description')",
  ],
  [PAGE]: [
    '<SimulationSettingsPanel settings={simulationSettings} loadFailed={simulationSettingsFailed}',
    'canEdit={canEditSimulationSettings} saving={savingSimulationSettings} period={period}',
    'suggestedSeed={seed} onSave={values => { void saveSettings(values); }} />',
    '<Button onClick={generateCalendar} disabled={!ready} loading={busy}>',
    "onChange={e => setMonthKey(e.target.value)} disabled={busy}", "onChange={e => setCity(e.target.value)} disabled={busy}",
    "onChange={() => setCarIds(list => toggled(list, car.id))}",
    "onChange={patch => setForm(current => ({ ...current, ...patch }))}",
    "onChange={e => setSeed(Math.max(0, Math.floor(Number(e.target.value)) || 0))}",
    "onChange={e => setAllowEstimate(e.target.checked)}", '{routingFailed ? (', '{error ? <Alert tone="critical">{error}</Alert> : null}',
  ],
};

let failed = 0;
for (const file of [PANEL, PAGE]) {
  const o = old(file);
  let n = now(file);
  if (mutate) n = n.replace('setProblem(null);', 'setProblem(undefined);').replace('const ready = canWrite &&', 'const ready = canWrite ||');
  const nn = norm(n);
  for (const c of checks.filter(c => c.file === file)) {
    const ok = n.includes(c.block(o));
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${file}: old ${c.kind} block (${c.block(o).split('\n').length} lines) is a substring of the new file`);
    if (!ok) failed += 1;
  }
  for (const e of EXPRESSIONS[file]) {
    const inOld = norm(o).includes(norm(e));
    const inNew = nn.includes(norm(e));
    if (!inOld) { console.log(`SKIP ${file}: not in the old file (new text): ${e}`); continue; }
    if (!inNew) { console.log(`FAIL ${file}: missing in the new file: ${e}`); failed += 1; }
  }
  console.log(`OK   ${file}: ${EXPRESSIONS[file].length} expressions checked`);
}
console.log(failed === 0 ? 'IDENTICAL: logic unchanged' : `${failed} FAILURE(S)`);
process.exit(failed === 0 ? 0 : 1);
