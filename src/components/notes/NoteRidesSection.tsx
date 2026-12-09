import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Trash2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useTranslation } from '../../contexts/LanguageContext';
import { useToast } from '../../contexts/ToastContext';
import { Alert, Button, Field, Input, ltrFigureText } from '../ui';
import {
  deleteNoteRide, insertNoteRide, loadNoteRides, type NoteRide,
} from '../../lib/noteRidesClient';
import {
  EMPTY_NOTE_RIDE_FORM, readNoteRideForm, rideDurationLabel, type NoteRideForm,
} from '../../utils/noteRideInput';

const BERLIN_CLOCK = new Intl.DateTimeFormat('de-DE', {
  timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** DD.MM.YYYY HH:mm in Berlin time, written from the parts so no locale adds a comma. */
function berlinStamp(iso: string): string {
  const p = Object.fromEntries(BERLIN_CLOCK.formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return `${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute}`;
}
const KM = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 2 });

interface Props {
  noteId: string;
  companyId: string;
  /** The note names a vehicle; the database refuses a ride on one that does not. */
  hasVehicle: boolean;
  mayEdit: boolean;
  /** Called after a ride was added or removed, so the page's counts follow. */
  onChanged: () => void;
}

const GUARD_HINT_KEYS: Record<string, string> = {
  note_without_vehicle: 'notes.rides.needVehicle',
  company_mismatch: 'notes.rides.problem.company',
  note_ride_immutable_link: 'notes.rides.problem.immutable',
};

/** The sentence for a refused write: the guard's hint, a check or a privilege error, else the generic one. Never the raw message. */
function refusalKey(error: { hint?: string; code?: string } | null | undefined): string {
  const hinted = GUARD_HINT_KEYS[error?.hint ?? ''];
  if (hinted) return hinted;
  if (error?.code === '23514') return 'notes.rides.problem.rule';
  if (error?.code === '42501') return 'notes.rides.problem.denied';
  return 'notes.rides.addFailed';
}

/** "Fahrten zur Notiz": the rides the office types on a note. The simulator's Fahrtenbuch reads them; nothing else does. */
export function NoteRidesSection({ noteId, companyId, hasVehicle, mayEdit, onChanged }: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [rides, setRides] = useState<NoteRide[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [form, setForm] = useState<NoteRideForm>(EMPTY_NOTE_RIDE_FORM);
  const [busy, setBusy] = useState(false);

  // Only the newest read may install its answer, so a slow one cannot overwrite a later list.
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const loaded = await loadNoteRides(supabase, companyId, noteId);
      if (mine !== latest.current) return;
      setRides(loaded);
      setLoadFailed(false);
    } catch {
      if (mine === latest.current) setLoadFailed(true);
    }
  }, [companyId, noteId]);

  useEffect(() => {
    void reload();
    return () => { latest.current += 1; };
  }, [reload]);

  const submit = async () => {
    const read = readNoteRideForm(form);
    if (!read.ok) { showToast('error', t(`notes.rides.problem.${read.problem}` as never)); return; }
    setBusy(true);
    try {
      await insertNoteRide(supabase, companyId, noteId, read.row);
      setForm(EMPTY_NOTE_RIDE_FORM);
      showToast('success', t('notes.rides.added'));
      await reload();
      onChanged();
    } catch (error: any) {
      showToast('error', t(refusalKey(error) as never));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (ride: NoteRide) => {
    setBusy(true);
    try {
      const outcome = await deleteNoteRide(supabase, companyId, ride.id);
      if (outcome === 'refused') showToast('error', t('common.writeRefused'));
      else if (outcome === 'gone') showToast('error', t('common.writeAlreadyGone'));
      else showToast('success', t('notes.rides.removed'));
      await reload();
      onChanged();
    } catch (error: any) {
      showToast('error', error?.message || t('notes.rides.removeFailed'));
    } finally {
      setBusy(false);
    }
  };

  const set = (patch: Partial<NoteRideForm>) => setForm(f => ({ ...f, ...patch }));

  return (
    <section className="grid gap-3 rounded-control border border-line p-3">
      <div>
        <h3 className="text-sm font-medium text-fg-muted">{t('notes.rides.title')}</h3>
        <p className="mt-1 text-xs text-fg-subtle">{t('notes.rides.hint')}</p>
      </div>
      {loadFailed && <Alert tone="critical">{t('notes.rides.loadFailed')}</Alert>}
      {!loadFailed && rides !== null && rides.length === 0 && (
        <p className="text-xs text-fg-subtle">{t('notes.rides.empty')}</p>
      )}
      {rides && rides.length > 0 && (
        <ul className="grid gap-2">
          {rides.map(ride => (
            <li key={ride.id} className="flex items-start justify-between gap-2 text-sm">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-1.5">
                  <bdi>{ride.from_address}</bdi>
                  <ArrowRight className="size-3.5 shrink-0 rtl:-scale-x-100" aria-hidden />
                  <bdi>{ride.to_address}</bdi>
                </p>
                <p className="text-xs tabular-nums text-fg-subtle">
                  {ltrFigureText(`${KM.format(ride.km)} km`)}{' · '}
                  {ltrFigureText(`${berlinStamp(ride.start_at)} – ${berlinStamp(ride.end_at)}`)}
                  {' · '}{ltrFigureText(`${rideDurationLabel(ride.start_at, ride.end_at)} h`)}
                </p>
              </div>
              {mayEdit && (
                <Button type="button" variant="ghost" size="icon-sm" disabled={busy}
                  aria-label={t('notes.rides.remove')} onClick={() => void remove(ride)}>
                  <Trash2 aria-hidden />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {mayEdit && !hasVehicle && <p className="text-xs text-fg-subtle">{t('notes.rides.needVehicle')}</p>}
      {mayEdit && hasVehicle && (
        <div className="grid gap-3" role="group" aria-label={t('notes.rides.add')}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('notes.rides.from')} required>
              <Input value={form.from} maxLength={200} onChange={e => set({ from: e.target.value })} />
            </Field>
            <Field label={t('notes.rides.to')} required>
              <Input value={form.to} maxLength={200} onChange={e => set({ to: e.target.value })} />
            </Field>
            <Field label={t('notes.rides.km')} required>
              <Input inputMode="decimal" value={form.km} onChange={e => set({ km: e.target.value })} />
            </Field>
            <span className="hidden sm:block" />
            <Field label={t('notes.rides.start')} required>
              <Input type="datetime-local" value={form.start} onChange={e => set({ start: e.target.value })} />
            </Field>
            <Field label={t('notes.rides.end')} required>
              <Input type="datetime-local" value={form.end} onChange={e => set({ end: e.target.value })} />
            </Field>
          </div>
          <div className="flex justify-end">
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void submit()}>
              {t('notes.rides.add')}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
