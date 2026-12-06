// Type-only: this module names a dictionary key beside its German label.
import type { EngineMessageKey } from '../i18n/engineMessageTypes';

export type WarningCategory =
  | 'critical'
  | 'transfer'
  | 'shift'
  | 'target'
  | 'note';

export interface CategorizedWarning {
  category: WarningCategory;
  text: string;
  date: string | null;
}

export interface WarningGroup {
  category: WarningCategory;
  /** German, as this module has always written it. The screen's fallback. */
  label: string;
  labelKey: EngineMessageKey;
  color: string;
  bgColor: string;
  borderColor: string;
  items: CategorizedWarning[];
}

const DATE_PREFIX = /^(\d{4}-\d{2}-\d{2}):\s*/;

function extractDate(text: string): string | null {
  const m = text.match(DATE_PREFIX);
  return m ? m[1] : null;
}

/**
 * The German fragments below are DISCRIMINATORS, not messages: they match the
 * text the engines produced, so they must stay exactly as they are. Translating
 * one would silently move every warning it matched into `critical`.
 */
function classify(text: string): WarningCategory {
  // A protected trip is a fact a driver note refers to; what it breaks is a note
  // for a person, not a defect in the plan, so it must not fall into `critical`.
  if (text.includes('Geschützte Fahrt')) return 'note';

  if (
    text.includes('Ueberlappende Fahrten') ||
    text.includes('Mehr als 3 Schichten') ||
    text.includes('nicht abgedeckt') ||
    text.includes('uncovered') ||
    text.includes('partially_covered') ||
    text.includes('Fahrt nicht in Schicht') ||
    text.includes('liegt ausserhalb')
  ) return 'critical';

  if (
    text.includes('Transfer') ||
    text.includes('transfer') ||
    text.includes('Anschlussfahrt') ||
    text.includes('knappe Anschlussfahrten') ||
    text.includes('kritische Transfer')
  ) return 'transfer';

  if (
    text.includes('laenger als') ||
    text.includes('Schicht') ||
    text.includes('Pause') ||
    text.includes('Arbeitszeit')
  ) return 'shift';

  if (
    text.includes('Pflichtnotiz') ||
    text.includes('Bestehender Stundennachweis') ||
    text.includes('Fahrer nicht in aktiver')
  ) return 'note';

  if (
    text.includes('Gehalt') ||
    text.includes('Salary') ||
    text.includes('Zielgehalt') ||
    text.includes('Stunden') ||
    text.includes('hourly')
  ) return 'target';

  return 'critical';
}

const GROUP_META: Record<WarningCategory, { label: string; labelKey: EngineMessageKey; color: string; bgColor: string; borderColor: string }> = {
  critical: {
    label: 'Kritische Konflikte',
    labelKey: 'engine.warningGroup.critical',
    color: 'rgb(var(--critical))',
    bgColor: 'rgb(var(--critical) / 0.06)',
    borderColor: 'rgb(var(--critical) / 0.3)',
  },
  transfer: {
    label: 'Anschlussfahrt-Warnungen',
    labelKey: 'engine.warningGroup.transfer',
    color: 'rgb(var(--caution))',
    bgColor: 'rgb(var(--caution) / 0.06)',
    borderColor: 'rgb(var(--caution) / 0.3)',
  },
  shift: {
    label: 'Schicht-Warnungen',
    labelKey: 'engine.warningGroup.shift',
    color: 'rgb(var(--info))',
    bgColor: 'rgb(var(--info) / 0.06)',
    borderColor: 'rgb(var(--info) / 0.3)',
  },
  target: {
    label: 'Ziel / Gehalt',
    labelKey: 'engine.warningGroup.target',
    color: 'rgb(var(--violet))',
    bgColor: 'rgb(var(--violet) / 0.06)',
    borderColor: 'rgb(var(--violet) / 0.3)',
  },
  note: {
    label: 'Notizen & Hinweise',
    labelKey: 'engine.warningGroup.note',
    color: 'rgb(var(--positive))',
    bgColor: 'rgb(var(--positive) / 0.06)',
    borderColor: 'rgb(var(--positive) / 0.3)',
  },
};

const CATEGORY_ORDER: WarningCategory[] = ['critical', 'transfer', 'shift', 'target', 'note'];

export function categorizeWarnings(warnings: string[]): WarningGroup[] {
  const seen = new Set<string>();
  const buckets = new Map<WarningCategory, CategorizedWarning[]>();
  for (const cat of CATEGORY_ORDER) buckets.set(cat, []);

  for (const w of warnings) {
    const key = w.trim();
    if (seen.has(key)) continue;
    seen.add(key);

    const cat = classify(w);
    const date = extractDate(w);
    buckets.get(cat)!.push({ category: cat, text: w, date });
  }

  const groups: WarningGroup[] = [];
  for (const cat of CATEGORY_ORDER) {
    const items = buckets.get(cat)!;
    if (items.length === 0) continue;
    groups.push({ ...GROUP_META[cat], category: cat, items });
  }
  return groups;
}

export function formatDateDE(dateStr: string): string {
  const [y, m, d] = dateStr.split('-');
  return `${d}.${m}.${y}`;
}

export function groupByDate(items: CategorizedWarning[]): Map<string, CategorizedWarning[]> {
  const map = new Map<string, CategorizedWarning[]>();
  for (const item of items) {
    const key = item.date ?? '_no_date';
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(item);
  }
  return map;
}
