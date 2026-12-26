import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import { useToast } from '../../contexts/ToastContext';
import { supabase } from '../../lib/supabase';
import { loadProtectedTripLinks } from '../../lib/protectedTripLinks';
import { insertNoteTripLinks, loadNoteTrips, removeNoteTripLink } from '../../lib/noteTripsClient';
import { loadTripExportMarks } from '../../lib/tripExports';
import { useTripExportsOnOpen } from '../../hooks/useTripExportsOnOpen';
import { ourTripsAnswerNote } from '../../utils/noteTripAnswer';
import { offeredForLinking, type TripExportMarks, type TripExportState } from '../../utils/tripExports';
import { TripExportBadge } from '../TripExportBadge';
import {
  indexProtectedTripLinks, protectedTripErrorText, type ProtectedTripLink,
} from '../../utils/protectedTrips';
import {
  EMPTY_NOTE_TRIP_FILTER, TRIP_PROBLEM_KEYS, TRIP_WARNING_KEYS, checkRemovalReason, filterNoteTrips,
  newLinkRows, noteFilterSeed, noteTripWindow, normalizePlate, platesOf, preselectedPlate, tripRowState,
  type NoteTripFilter, type NoteTripListFields,
} from '../../utils/noteTripWindow';
import {
  PROPOSAL_WINDOW_MINUTES, proposalDisabledReason, proposalLabelKey, type Proposal,
} from '../../utils/noteTripProposals';
import {
  Alert, Badge, Button, Checkbox, DataTable, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, EmptyState, Field, Input, LtrFigure, NativeSelect, cn, ltrFigureText,
  type DataTableColumn,
} from '../ui';
import { controlFrameClass } from '../ui/Input';

export interface NoteTripsDialogNote {
  id: string;
  driver_id: string;
  driverName: string | null;
  note_date: string;
  start_date?: string | null;
  end_date?: string | null;
  /** The plate of the note's car, when it names one: preselected in the plate filter. */
  plate: string | null;
  /** The note's own time window (`HH:MM` or `HH:MM:SS`): preselected in the From/To filters. */
  startTime?: string | null;
  endTime?: string | null;
}

export interface NoteTripsDialogProps {
  note: NoteTripsDialogNote | null;
  companyId: string;
  mayEdit: boolean;
  /** The database's trips for the note's ride start, best first; asked again on every load, never stored. */
  proposals?: readonly Proposal[];
  onClose: () => void;
  /** The links changed; the Notes page reads its counts again. */
  onChanged: () => void;
  /**
   * The company is connected to Reidey. Then, and only for a person who may edit notes, a note our own trips do not
   * answer asks Reidey once for newly exported trips (`hooks/useTripExportsOnOpen.ts`).
   */
  reideyConnected?: boolean;
}

/** `YYYY-MM-DD` as `DD.MM.YYYY`, without a time zone in between. */
const germanDate = (iso: string): string => iso.split('-').reverse().join('.');

const textareaClass = cn(controlFrameClass, 'h-auto resize-none py-2 [@media(pointer:coarse)]:h-auto');

/**
 * The trips of a note's driver around the note, to be protected (geschützte
 * Fahrt) by a person. Draws what `utils/noteTripWindow.ts` decides; the
 * database refuses anything the rules do not allow, and its refusal is shown
 * in the user's language.
 */
export function NoteTripsDialog({
  note, companyId, mayEdit, proposals = [], onClose, onChanged, reideyConnected = false,
}: NoteTripsDialogProps) {
  const { t, tPlural } = useTranslation();
  const { showToast } = useToast();
  const [trips, setTrips] = useState<NoteTripListFields[]>([]);
  const [links, setLinks] = useState<ProtectedTripLink[]>([]);
  const [marks, setMarks] = useState<TripExportMarks>(new Map());
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [filter, setFilter] = useState<NoteTripFilter>(EMPTY_NOTE_TRIP_FILTER);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const [removing, setRemoving] = useState<ProtectedTripLink | null>(null);
  const [reason, setReason] = useState('');
  const [reasonProblem, setReasonProblem] = useState('');

  const tripWindow = useMemo(() => (note ? noteTripWindow(note) : null), [note]);
  // The proposals' trip ids the last load asked the export state of.
  const askedProposalIds = useRef<ReadonlySet<string>>(new Set());
  const proposalKey = proposals.map(proposal => proposal.trip_id).join(',');

  // One counter for every read: only the read that STARTED last writes anything, `loading` included. Reads overlap
  // (the opening, a proposal, a save, Reidey's answer, a return to the tab); without it a read that started before a
  // save would show a linked ride as free. Closing or another note moves it too.
  const readSeq = useRef(0);
  // Moves on every opening: the plate filter is seeded by the first successful read of an opening only, and a failed
  // silent read is a failed load only while nothing was loaded for it.
  const opening = useRef(0);
  const seededFor = useRef(-1);
  const loadedFor = useRef(-1);
  const proposalsRef = useRef(proposals);
  proposalsRef.current = proposals;
  const silentRead = useRef<() => Promise<void>>(async () => {});

  const tripExports = useTripExportsOnOpen({
    noteId: note?.id ?? null,
    enabled: reideyConnected && mayEdit,
    read: () => silentRead.current(),
    onChanged,
  });
  const report = tripExports.report;

  /**
   * Reads the note's trips, links and export marks. A silent read draws no skeleton and keeps the list, the ticks and
   * the filters; one that fails keeps what is on the screen.
   */
  const load = useCallback(async (proposalTripIds: readonly string[], silent: boolean) => {
    if (!note) return;
    const seq = ++readSeq.current;
    const thisOpening = opening.current;
    askedProposalIds.current = new Set(proposalTripIds);
    if (!silent) {
      setLoading(true);
      setLoadFailed(false);
    }
    try {
      const label = t('noteTrips.loadLabel');
      const live = await loadProtectedTripLinks(supabase, companyId, { label });
      const linkedTripIds = live.filter(link => link.noteId === note.id).map(link => link.tripId);
      const rows = await loadNoteTrips(supabase, {
        companyId, driver: { id: note.driver_id, name: note.driverName }, window: tripWindow, linkedTripIds, label,
      });
      // Every trip the dialog can show, the proposals included: a withdrawn proposal must not be offered either.
      const exportMarks = await loadTripExportMarks(supabase, companyId, [...rows.map(row => row.id), ...proposalTripIds]);
      if (seq !== readSeq.current) return;
      setMarks(exportMarks);
      setLinks(live);
      setTrips(rows);
      // "All plates" is the empty value, so a later read must not seed it again over the person's choice.
      if (seededFor.current !== thisOpening) {
        seededFor.current = thisOpening;
        setFilter(prev => (prev.plate ? prev : { ...prev, plate: preselectedPlate(note.plate, platesOf(rows)) }));
      }
      loadedFor.current = thisOpening;
      setLoadFailed(false);
      report(ourTripsAnswerNote({
        note, links: live, proposals: proposalTripIds.map(trip_id => ({ trip_id })), trips: rows, marks: exportMarks,
      }));
    } catch {
      if (seq !== readSeq.current) return;
      // An empty list would say "no trips": a silent read that fails before anything was loaded is a failed load.
      if (!silent || loadedFor.current !== thisOpening) setLoadFailed(true);
      report(null);
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, [note, companyId, tripWindow, t, report]);
  silentRead.current = () => load(proposalsRef.current.map(proposal => proposal.trip_id), true);

  useEffect(() => {
    opening.current += 1;
    setSelected(new Set());
    setProblem('');
    setRemoving(null);
    setFilter(noteFilterSeed(note));
    setTrips([]);
    setMarks(new Map());
    if (!note) return;
    void load(proposals.map(proposal => proposal.trip_id), false);
    return () => { readSeq.current += 1; };
    // Reload only when another note is opened; `load` changes with the language.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note?.id]);

  // Proposals that arrive while the dialog is open are read again, silently; ones already asked about, or gone, are
  // not. A proposal that arrives later is not an opening: its read never asks Reidey.
  useEffect(() => {
    if (!note) return;
    const ids = proposalKey ? proposalKey.split(',') : [];
    if (ids.every(id => askedProposalIds.current.has(id))) return;
    void load(ids, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposalKey]);

  const index = useMemo(() => indexProtectedTripLinks(links), [links]);
  // A withdrawn export is not offered for a new link; this note's links stay. A failed read offers nothing.
  const offered = useMemo(
    () => (loadFailed ? [] : offeredForLinking(trips, trip => trip.id, marks,
      id => (index.get(id) ?? []).some(link => link.noteId === note?.id))),
    [loadFailed, trips, marks, index, note?.id],
  );
  const offeredProposals = useMemo(
    () => (loadFailed ? [] : offeredForLinking(proposals, proposal => proposal.trip_id, marks)),
    [loadFailed, proposals, marks],
  );

  const plates = useMemo(() => {
    const loaded = platesOf(offered);
    const noteKey = normalizePlate(note?.plate);
    return note?.plate && !loaded.some(p => normalizePlate(p) === noteKey)
      ? [...loaded, note.plate].sort()
      : loaded;
  }, [offered, note?.plate]);
  const shown = useMemo(() => filterNoteTrips(offered, filter), [offered, filter]);
  // The filters open pre-filled from the note, so hidden rides have to be said out loud.
  const hidden = offered.length - shown.length;
  const allHidden = hidden > 0 && shown.length === 0;
  // Withdrawn exports are left out of the list, so an empty list must not read as "no trips".
  const withheld = loadFailed ? 0 : trips.length - offered.length;
  const allWithheld = withheld > 0 && offered.length === 0;
  const withheldLine = tPlural({ one: 'noteTrips.withheld.one', other: 'noteTrips.withheld.other' }, withheld);
  const stateOf = (trip: NoteTripListFields) => tripRowState(trip, {
    noteDriverId: note?.driver_id ?? '', noteId: note?.id ?? '', links: index.get(trip.id) ?? [],
  });
  // What is counted and saved: the ticks on trips still offered and still selectable. A tick stays in `selected`,
  // but a trip whose export was withdrawn after it was ticked counts for nothing, in the footer and in the insert.
  const offeredIds = new Set([
    ...offered.filter(trip => stateOf(trip).selectable).map(trip => trip.id),
    ...offeredProposals.filter(p => proposalDisabledReason(p, note?.driver_id ?? '') === null).map(p => p.trip_id),
  ]);
  const chosen = [...selected].filter(id => offeredIds.has(id));
  const busy = saving || loading || loadFailed;

  const toggle = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const refresh = async () => {
    await load(proposals.map(proposal => proposal.trip_id), false);
    onChanged();
  };

  const save = async () => {
    if (!note || chosen.length === 0) return;
    setSaving(true);
    setProblem('');
    try {
      // The INSERT policy requires created_by to be the signed-in account.
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error(t('common.error'));
      const userId = user.id;
      await insertNoteTripLinks(supabase, newLinkRows(companyId, note.id, userId, chosen));
      showToast('success', t('noteTrips.saved'));
      setSelected(new Set());
      await refresh();
    } catch (error) {
      setProblem(protectedTripErrorText(t, error as { message?: string; hint?: string }) || t('common.error'));
    } finally {
      setSaving(false);
    }
  };

  const confirmRemoval = async () => {
    if (!removing) return;
    const check = checkRemovalReason(reason);
    if (!check.ok) { setReasonProblem(t(check.key)); return; }
    setSaving(true);
    try {
      const outcome = await removeNoteTripLink(supabase, companyId, removing.linkId, check.reason);
      if (outcome === 'refused') { setReasonProblem(t('common.writeRefused')); return; }
      showToast(outcome === 'done' ? 'success' : 'error', t(outcome === 'done' ? 'noteTrips.removed' : 'common.writeAlreadyGone'));
      setRemoving(null);
      setReason('');
      await refresh();
    } catch (error) {
      setReasonProblem(protectedTripErrorText(t, error as { message?: string; hint?: string }) || t('common.error'));
    } finally {
      setSaving(false);
    }
  };

  const columns: DataTableColumn<NoteTripListFields>[] = [
    {
      id: 'select',
      header: <span className="sr-only">{t('noteTrips.col.select')}</span>,
      cell: trip => {
        const state = stateOf(trip);
        return (
          <Checkbox
            label={<span className="sr-only">{t('noteTrips.col.select')}</span>}
            checked={state.linked || selected.has(trip.id)}
            disabled={!state.selectable || !mayEdit || busy}
            onChange={() => toggle(trip.id)}
          />
        );
      },
    },
    {
      id: 'date',
      header: t('common.date'),
      className: 'whitespace-nowrap tabular-nums',
      cell: trip => <LtrFigure>{germanDate(trip.trip_date)}</LtrFigure>,
    },
    {
      id: 'time',
      header: t('noteTrips.col.time'),
      className: 'whitespace-nowrap tabular-nums',
      cell: trip => (
        <LtrFigure>
          {trip.start_time ? trip.start_time.slice(0, 5) : '—'}–{trip.end_time ? trip.end_time.slice(0, 5) : '—'}
        </LtrFigure>
      ),
    },
    {
      id: 'plate',
      header: t('imp.trips.plate'),
      className: 'whitespace-nowrap',
      cell: trip => (trip.car_identifier ? <LtrFigure>{trip.car_identifier}</LtrFigure> : '—'),
    },
    {
      id: 'route',
      header: t('noteTrips.col.route'),
      hideBelow: 'md',
      cell: trip => (
        <span className="grid gap-0.5 text-xs text-fg-muted">
          <span>{trip.route_start || '—'}</span>
          <span>{trip.route_end || '—'}</span>
        </span>
      ),
    },
    { id: 'state', header: t('noteTrips.col.state'), cell: trip => <TripState state={stateOf(trip)} exported={marks.get(trip.id)} t={t} /> },
  ];

  const removeAction = (trip: NoteTripListFields) => {
    const link = (index.get(trip.id) ?? []).find(l => l.noteId === note?.id);
    if (!link || !mayEdit) return null;
    return (
      <Button type="button" variant="ghost" size="sm" disabled={saving}
        onClick={() => { setRemoving(link); setReason(''); setReasonProblem(''); }}>
        {t('noteTrips.remove')}
      </Button>
    );
  };

  return (
    <Dialog open={note !== null} onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>{t('noteTrips.title')}</DialogTitle>
          <DialogDescription>
            {tripWindow
              ? t('noteTrips.description', {
                driver: note?.driverName ?? '', from: germanDate(tripWindow.from), to: germanDate(tripWindow.to),
              })
              : t('noteTrips.noWindow')}
          </DialogDescription>
        </DialogHeader>

        {offeredProposals.length > 0 && (
          <ProposalList
            marks={marks} proposals={offeredProposals} noteDriverId={note?.driver_id ?? ''} driverName={note?.driverName ?? ''}
            selected={selected} disabled={!mayEdit || busy} onToggle={toggle} t={t}
          />
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label={t('imp.trips.plate')}>
            <NativeSelect value={filter.plate} onChange={e => setFilter(f => ({ ...f, plate: e.target.value }))}>
              <option value="">{t('imp.trips.allPlates')}</option>
              {plates.map(plate => <option key={plate} value={normalizePlate(plate)}>{plate}</option>)}
            </NativeSelect>
          </Field>
          <Field label={t('noteTrips.filter.timeFrom')}>
            <Input type="time" value={filter.timeFrom} onChange={e => setFilter(f => ({ ...f, timeFrom: e.target.value }))} />
          </Field>
          <Field label={t('noteTrips.filter.timeTo')}>
            <Input type="time" value={filter.timeTo} onChange={e => setFilter(f => ({ ...f, timeTo: e.target.value }))} />
          </Field>
        </div>

        {withheld > 0 && !allWithheld && <p className="text-sm text-fg-muted">{withheldLine}</p>}

        {!loadFailed && hidden > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-fg-muted">{t('noteTrips.filter.hidden', { hidden, total: offered.length })}</p>
            <Button type="button" variant="secondary" size="sm" onClick={() => setFilter(EMPTY_NOTE_TRIP_FILTER)}>
              {t('noteTrips.filter.showAll')}
            </Button>
          </div>
        )}

        {tripExports.line && <p role="status" className="text-sm text-fg-muted">{t(tripExports.line)}</p>}

        {loadFailed ? (
          <Alert tone="critical">{t('noteTrips.loadFailed')}</Alert>
        ) : (
          <DataTable
            caption={t('noteTrips.title')}
            columns={columns}
            rows={shown}
            getRowId={trip => trip.id}
            density="compact"
            loading={loading}
            rowActions={removeAction}
            rowActionsLabel={t('noteTrips.remove')}
            scrollClassName="max-h-[24rem]"
            emptyState={
              <EmptyState
                size="sm"
                title={t(allWithheld ? 'noteTrips.empty.withheldTitle'
                  : allHidden ? 'noteTrips.empty.filteredTitle'
                    : reideyConnected ? 'noteTrips.empty.reideyTitle' : 'noteTrips.empty.title')}
                description={allWithheld ? withheldLine : allHidden ? t('noteTrips.empty.filteredHint') : tripWindow
                  ? t(reideyConnected ? 'noteTrips.empty.reideyHint' : 'noteTrips.empty.hint', {
                      driver: note?.driverName ?? '',
                      from: germanDate(tripWindow.from),
                      to: germanDate(tripWindow.to),
                    })
                  : t('noteTrips.noWindow')}
              />
            }
          />
        )}

        {removing && (
          <div className="grid gap-2 rounded-control border border-line p-3">
            <p className="text-sm font-medium text-fg">{t('noteTrips.removal.title')}</p>
            <Field id="note-trip-removal-reason" label={t('noteTrips.removal.reason')}
              hint={t('noteTrips.removal.hint')} error={reasonProblem || undefined}>
              <textarea id="note-trip-removal-reason" rows={3}
                value={reason} onChange={e => setReason(e.target.value)} className={textareaClass} />
            </Field>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="secondary" disabled={saving} onClick={() => setRemoving(null)}>
                {t('common.cancel')}
              </Button>
              <Button type="button" disabled={saving} onClick={() => { void confirmRemoval(); }}>
                {t('noteTrips.removal.confirm')}
              </Button>
            </div>
          </div>
        )}

        {problem && <Alert tone="critical">{problem}</Alert>}

        <DialogFooter>
          <span className="me-auto self-center text-sm text-fg-muted">
            {tPlural({ one: 'noteTrips.selected.one', other: 'noteTrips.selected.other' }, chosen.length)}
          </span>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>{t('common.close')}</Button>
          {mayEdit && (
            <Button type="button" disabled={busy || chosen.length === 0}
              onClick={() => { void save(); }}>
              {t('common.save')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface TripStateProps {
  state: ReturnType<typeof tripRowState>;
  exported: TripExportState | undefined;
  t: ReturnType<typeof useTranslation>['t'];
}

/** The status cell: protected, or why it cannot be, plus warnings. A word, never colour alone. */
function TripState({ state, exported, t }: TripStateProps) {
  return (
    <span className="grid gap-1 text-xs">
      {state.linked && <Badge tone="positive">{t('protectedTrips.badge')}</Badge>}
      {state.automatic && <Badge>{t('noteTrips.state.automatic')}</Badge>}
      {exported && <span><TripExportBadge state={exported} /></span>}
      {state.linkedByOtherNote && !state.linked && <Badge>{t('noteTrips.state.otherNote')}</Badge>}
      {state.problem && <span className="text-fg-muted">{t(TRIP_PROBLEM_KEYS[state.problem])}</span>}
      {state.warnings.map(warning => (
        <Badge key={warning} tone="caution" className="whitespace-normal">{t(TRIP_WARNING_KEYS[warning])}</Badge>
      ))}
    </span>
  );
}

interface ProposalListProps {
  proposals: readonly Proposal[];
  marks: TripExportMarks;
  noteDriverId: string;
  driverName: string;
  selected: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (tripId: string) => void;
  t: ReturnType<typeof useTranslation>['t'];
}

/** Trips near the ride start the driver gave. Unticked until the office ticks one; saving is the dialog's. */
function ProposalList({ proposals, marks, noteDriverId, driverName, selected, disabled, onToggle, t }: ProposalListProps) {
  return (
    <section className="grid gap-2 rounded-control border border-line p-3" aria-labelledby="note-trip-proposals">
      <div>
        <h3 id="note-trip-proposals" className="text-sm font-medium text-fg">{t('noteTrips.proposal.title')}</h3>
        <p className="text-xs text-fg-muted">
          {t('noteTrips.proposal.hint', { driver: driverName, minutes: ltrFigureText(String(PROPOSAL_WINDOW_MINUTES)) })}
        </p>
      </div>
      <ul className="grid gap-2">
        {proposals.map(proposal => {
          const reasonKey = proposalDisabledReason(proposal, noteDriverId);
          return (
            <li key={proposal.trip_id} className="grid gap-1 border-t border-line pt-2 first:border-t-0 first:pt-0">
              <Checkbox
                label={<span className="sr-only">{t('noteTrips.proposal.select')}</span>}
                checked={selected.has(proposal.trip_id)}
                disabled={reasonKey !== null || disabled}
                onChange={() => { if (reasonKey === null && !disabled) onToggle(proposal.trip_id); }}
              />
              <ProposalDetails
                proposal={proposal} exported={marks.get(proposal.trip_id) ?? proposal.reidey_export}
                reasonKey={reasonKey} t={t}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ProposalDetails({ proposal, exported, reasonKey, t }: {
  proposal: Proposal; exported: TripExportState | undefined; reasonKey: string | null; t: ProposalListProps['t'];
}) {
  const driver = proposal.assigned_driver_name ?? proposal.original_driver_name;
  return (
    <div className="grid gap-0.5 ps-[26px] text-xs text-fg-muted">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <LtrFigure>{germanDate(proposal.trip_date)}</LtrFigure>
        <LtrFigure>
          {proposal.start_time ? proposal.start_time.slice(0, 5) : '—'}–{proposal.end_time ? proposal.end_time.slice(0, 5) : '—'}
        </LtrFigure>
        {proposal.car_identifier && <LtrFigure>{proposal.car_identifier}</LtrFigure>}
        {driver && <span>{driver}</span>}
        <span>
          <LtrFigure>±{Math.round(proposal.distance_seconds / 60)}</LtrFigure> {t('noteTrips.proposal.minutesUnit')}
        </span>
        <Badge>{t(proposalLabelKey(proposal.vehicle_match))}</Badge>
        {exported && <TripExportBadge state={exported} />}
        {proposal.previously_removed && <Badge tone="caution">{t('noteTrips.proposal.removedBefore')}</Badge>}
      </span>
      <span>{proposal.route_start || '—'} / {proposal.route_end || '—'}</span>
      {reasonKey && <span className="text-fg-muted">{t(reasonKey as never)}</span>}
    </div>
  );
}
