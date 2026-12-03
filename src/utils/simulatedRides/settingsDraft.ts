import type { CompanySimulationSettings } from '../../lib/simulationSettingsClient';
import { shareSettingProblem, type SharePercent, type ShareScope, type ShareSetting } from './monthlyRate';

/**
 * The settings panel's form state and how it becomes a stored setting
 * (FleetBook round 8, S8). Pure, so the refusals are tested without a screen.
 */

export type SettingsDraftMode = 'none' | 'fixed' | 'random';

export interface SettingsDraft {
  mode: SettingsDraftMode;
  percent: SharePercent;
  scope: ShareScope;
  /** As typed: a seed is text until it parses. */
  seed: string;
  returnToBase: boolean;
  studyMode: { enabled: boolean; targetUmsatzCents: number | null };
}

/** The database stores the seed as an integer, so a larger one is refused before it is sent. */
export const MAX_SETTINGS_SEED = 2_147_483_647;

/** `study_target_umsatz_cents` is an integer column too. */
export const MAX_STUDY_TARGET_CENTS = 2_147_483_647;

export type SettingsDraftProblem = 'seed_invalid' | 'study_target_required';

export interface StudyModeSetting {
  enabled: boolean;
  targetUmsatzCents: number | null;
}

/**
 * The study mode as the database can hold it: on with a whole positive target,
 * or off with none. `company_simulation_settings_study_shape` (20261202140000)
 * refuses every other pair, so a ticked box over an empty field is refused
 * here with a sentence, and a target left behind by an unticked box is dropped
 * rather than sent (the owner met the raw constraint error on 03.12.2026).
 */
export function studyModeFromDraft(
  study: StudyModeSetting,
): { ok: true; studyMode: StudyModeSetting } | { ok: false; problem: 'study_target_required' } {
  if (!study.enabled) return { ok: true, studyMode: { enabled: false, targetUmsatzCents: null } };
  const target = study.targetUmsatzCents;
  if (target === null || !Number.isInteger(target) || target <= 0 || target > MAX_STUDY_TARGET_CENTS) {
    return { ok: false, problem: 'study_target_required' };
  }
  return { ok: true, studyMode: { enabled: true, targetUmsatzCents: target } };
}

/** The form for a stored setting, or the empty form when none is stored (yet). */
export function draftFromSettings(settings: CompanySimulationSettings | null): SettingsDraft {
  const s = settings?.shareSetting ?? null;
  return {
    mode: s && (s.mode === 'fixed' || s.mode === 'random') ? s.mode : 'none',
    percent: s && s.mode === 'fixed' ? s.percent : 32,
    scope: s && s.mode === 'random' ? s.scope : 'month',
    seed: s && s.mode === 'random' && s.seed !== null && s.seed !== undefined ? String(s.seed) : '',
    returnToBase: settings?.returnToBase ?? false,
    studyMode: settings?.studyMode ?? { enabled: false, targetUmsatzCents: null },
  };
}

/** The draft as a setting, or why it cannot be one. The share is judged first, then the study mode. */
export function settingFromDraft(
  draft: SettingsDraft,
): { ok: true; shareSetting: ShareSetting | null; studyMode: StudyModeSetting } | { ok: false; problem: SettingsDraftProblem } {
  const share = shareFromDraft(draft);
  if (!share.ok) return share;
  const study = studyModeFromDraft(draft.studyMode);
  if (!study.ok) return study;
  return { ok: true, shareSetting: share.shareSetting, studyMode: study.studyMode };
}

/** The share half alone, for the preview: a bad study target must not hide a valid share. */
export function shareFromDraft(
  draft: SettingsDraft,
): { ok: true; shareSetting: ShareSetting | null } | { ok: false; problem: 'seed_invalid' } {
  if (draft.mode === 'none') return { ok: true, shareSetting: null };
  if (draft.mode === 'fixed') return { ok: true, shareSetting: { mode: 'fixed', percent: draft.percent } };
  const text = draft.seed.trim();
  const seed = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(seed) || seed > MAX_SETTINGS_SEED) return { ok: false, problem: 'seed_invalid' };
  const setting: ShareSetting = { mode: 'random', scope: draft.scope, seed };
  return shareSettingProblem(setting) ? { ok: false, problem: 'seed_invalid' } : { ok: true, shareSetting: setting };
}
