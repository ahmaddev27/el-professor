/**
 * The note trip dialog's question to Reidey (owner, 26.12.2026: "no load").
 *
 * The dialog reads our own trips first and reports every read it still owns
 * (`report`): whether our trips already answer the note, or null when the read
 * failed. Only the first read of an opening, and the first read after a return
 * to the tab, decide; when they say "not answered", Reidey is asked once through
 * `trip-exports-fetch`, which itself keeps one pause of 60 s after its last try.
 * An answered note, a failed read, a filter changed by hand and a proposal that
 * arrives later ask nothing.
 *
 * It is one hook beside `usePartnerCatchUp` so that the dialog only draws: the
 * hook holds the per-opening state, the one timer and the two listeners, and
 * calls the LATEST `read` and `onChanged` the dialog passes (it passes new ones
 * on every render).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';
import { askReideyForTrips, type TripExportsFetchOutcome } from '../lib/tripExportsFetch';
import type { TranslationKey } from '../i18n';

/** A fetch that was running, or a ring waiting for its 10 s window, is finished by then. */
export const READ_AGAIN_MS = 8_000;
/** `focus` and `visibilitychange` arrive together when a tab comes back. */
export const WAKE_GAP_MS = 2_000;

/** The quiet line above the table, or nothing. `busy` keeps "asking" until its read 8 s later. */
export function reideyLineOf(outcome: TripExportsFetchOutcome): TranslationKey | null {
  switch (outcome.state) {
    case 'fetched':
    case 'recent':
      return 'noteTrips.reidey.done';
    case 'busy':
      return 'noteTrips.reidey.asking';
    case 'token_rejected':
      return 'partner.inbox.error.tokenRejected';
    case 'seal_unreadable':
      return 'partner.inbox.error.sealUnreadable';
    case 'unavailable':
      return 'noteTrips.reidey.unavailable';
    case 'not_connected':
    case 'refused':
      return null;
  }
}

export interface TripExportsOnOpenOptions {
  /** The open note, null when the dialog is closed. A new id, or the same one opened again, is a new opening. */
  noteId: string | null;
  /** The company is connected to Reidey and the person may edit notes. */
  enabled: boolean;
  /** Read our own list again, silently; the read reports its own result. */
  read: () => Promise<void>;
  /** The links or trips may have changed: the Notes page reads its counts and proposals again. */
  onChanged: () => void;
}

export interface TripExportsOnOpen {
  line: TranslationKey | null;
  /** Called by the dialog for every read still current when it ends: answered, or null for a failed read. */
  report: (answered: boolean | null) => void;
}

export function useTripExportsOnOpen({ noteId, enabled, read, onChanged }: TripExportsOnOpenOptions): TripExportsOnOpen {
  const [line, setLine] = useState<TranslationKey | null>(null);
  const latest = useRef({ read, onChanged, enabled });
  latest.current = { read, onChanged, enabled };

  // Moves on every opening and every close, so an answer or a timer of an earlier one writes nothing.
  const opening = useRef(0);
  // The next read that reports decides whether to ask (the opening's, and the one after a return).
  const decideNext = useRef(false);
  // The last successful read's decision, for a connection or an edit right that arrives late.
  const lastAnswered = useRef<boolean | null>(null);
  const waitingForEnable = useRef(false);
  const asking = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastWake = useRef(0);

  const clearTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };

  const ask = useCallback(async () => {
    if (asking.current) return;
    const thisOpening = opening.current;
    asking.current = true;
    clearTimer();
    setLine('noteTrips.reidey.asking');
    const outcome = await askReideyForTrips(supabase);
    if (thisOpening !== opening.current) return;
    asking.current = false;
    setLine(reideyLineOf(outcome));
    if (outcome.entries > 0) {
      void (async () => {
        await latest.current.read();
        if (thisOpening === opening.current) latest.current.onChanged();
      })();
    }
    if (outcome.state === 'busy' || outcome.state === 'recent') {
      // The cleanup of an opening clears this timer, so it fires only inside the opening that set it.
      timer.current = setTimeout(() => {
        timer.current = null;
        void (async () => {
          await latest.current.read();
          if (thisOpening === opening.current && outcome.state === 'busy') setLine(null);
        })();
      }, READ_AGAIN_MS);
    }
  }, []);

  const report = useCallback((answered: boolean | null) => {
    if (answered !== null) lastAnswered.current = answered;
    if (!decideNext.current) return;
    decideNext.current = false;
    // A failed read decides nothing and asks nothing.
    if (answered === null) return;
    if (answered) {
      waitingForEnable.current = false;
      return;
    }
    if (latest.current.enabled) void ask();
    else waitingForEnable.current = true;
  }, [ask]);

  useEffect(() => {
    opening.current += 1;
    decideNext.current = noteId !== null;
    lastAnswered.current = null;
    waitingForEnable.current = false;
    asking.current = false;
    lastWake.current = 0;
    clearTimer();
    setLine(null);
    if (noteId === null) return;
    // Back from Reidey: read our own list (the ring has usually brought the ride), then decide again.
    const onWake = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastWake.current < WAKE_GAP_MS) return;
      lastWake.current = now;
      decideNext.current = true;
      void latest.current.read();
    };
    // A test renderer has no window: the opening still asks, only a return to the tab cannot happen there.
    const page = typeof window !== 'undefined' && typeof document !== 'undefined';
    if (page) {
      window.addEventListener('focus', onWake);
      document.addEventListener('visibilitychange', onWake);
    }
    return () => {
      opening.current += 1;
      clearTimer();
      if (page) {
        window.removeEventListener('focus', onWake);
        document.removeEventListener('visibilitychange', onWake);
      }
    };
  }, [noteId]);

  // A connection or an edit right that arrives after the opening's read asks then, once.
  useEffect(() => {
    if (!enabled || !waitingForEnable.current || lastAnswered.current !== false) return;
    waitingForEnable.current = false;
    void ask();
  }, [enabled, ask]);

  return { line, report };
}
