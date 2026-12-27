import { useEffect } from 'react';
import { Route } from 'react-router-dom';
import { NoteObligationsPanel } from '../../src/components/simulatedRides/NoteObligationsPanel';
import { supabase } from '../../src/lib/supabase';
import type { FullMonthResult } from '../../src/utils/simulatedRides/fullMonth';
import type { NoteObligation } from '../../src/utils/simulatedRides/noteObligations';

/** Notes in the simulated book (26.12.2026): the result panel, on invented data. Harness-only. */

const base: NoteObligation = {
  noteId: 'n', noteType: 'kontrolle', driverId: 'd', driverName: 'Fahrer Eins', days: ['2026-11-28'], plate: null,
  time: null, timeContradictory: false, outcome: 'simulated', cause: null, duty: { plate: 'XX-AB 12', startMs: 0, endMs: 1 }, realRides: 0, realWindow: null,
};

const LIST: NoteObligation[] = [
  { ...base, noteId: 'a', driverName: 'Fahrer Zwei', outcome: 'missing', cause: 'absent', duty: null, days: ['2026-11-27'], noteType: 'breakdown' },
  { ...base, noteId: 'b', driverName: 'Fahrer Drei', outcome: 'simulated', timeContradictory: true, days: ['2026-11-28'] },
  { ...base, noteId: 'c', driverName: 'Fahrer Eins', outcome: 'real_rides', realRides: 3, duty: null, days: ['2026-11-26'], noteType: 'accident' },
  { ...base, noteId: 'd', driverName: 'Fahrer Vier', outcome: 'simulated', days: ['2026-11-25'] },
  // Real rides that do not cover the note's window (27.12.2026, part 3): open, with the figures.
  {
    ...base, noteId: 'e', driverName: 'Fahrer Fünf', outcome: 'real_rides', realRides: 2, duty: null, days: ['2026-11-28'],
    realWindow: {
      count: 2, startMs: Date.parse('2026-11-28T10:30:00+01:00'), endMs: Date.parse('2026-11-28T11:15:00+01:00'),
      noteStartMs: Date.parse('2026-11-28T10:00:00+01:00'), noteEndMs: Date.parse('2026-11-28T12:00:00+01:00'),
    },
  },
];

const result = { noteObligations: LIST } as unknown as FullMonthResult;

function Screen() {
  useEffect(() => { void supabase.from('cars').select('id').then(() => undefined); }, []);
  return <div className="p-4"><NoteObligationsPanel result={result} /></div>;
}

export const NOTES_OBLIGATIONS_ROUTES = <Route path="notes-obligations" element={<Screen />} />;

export function notesObligationsInitialEntry(): string | undefined {
  return new URLSearchParams(window.location.search).get('screen') === 'notes-obligations' ? '/notes-obligations' : undefined;
}
