import type { TranslationKey } from '../i18n';
import type { NoteType } from './noteRules';

/**
 * The dictionary key naming each `driver_notes.note_type`. One map, read by the
 * Notes page and by the Fahrtenbuch's protected-trip badge, so the two never
 * name the same stored code differently. `noteTripWindow.test.ts` checks that it
 * covers every type `noteRules.ts` lists.
 */
export const NOTE_TYPE_LABEL_KEYS: Readonly<Record<NoteType, TranslationKey>> = {
  general: 'notes.type.general',
  sick: 'notes.type.sick',
  vacation: 'notes.type.vacation',
  off: 'notes.type.unavailable',
  blitzer: 'notes.type.speedCamera',
  accident: 'notes.type.accident',
  kontrolle: 'notes.type.inspection',
  breakdown: 'notes.type.breakdown',
  wait: 'notes.type.waiting',
  other: 'notes.type.other',
};

/** The label key of a stored note type, or null for a value this build does not know. */
export function noteTypeLabelKey(type: string | null | undefined): TranslationKey | null {
  return type && Object.prototype.hasOwnProperty.call(NOTE_TYPE_LABEL_KEYS, type)
    ? NOTE_TYPE_LABEL_KEYS[type as NoteType]
    : null;
}

/** The distinct label keys of the note types that protect a trip, in link order. */
export function protectingNoteTypeKeys(links: readonly { noteType: string | null }[]): TranslationKey[] {
  const keys: TranslationKey[] = [];
  for (const link of links) {
    const key = noteTypeLabelKey(link.noteType);
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}
