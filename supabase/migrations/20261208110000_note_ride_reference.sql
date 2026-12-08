-- ═══════════════════════════════════════════════════════════════════════════
--  A driver note carries the ride it came from, and the import links it on a
--  certain match (geschuetzte Fahrten, PR 4, the El-Professor half; 08.12.2026)
-- ═══════════════════════════════════════════════════════════════════════════
--
--  Reidey now sends, with a note, the ride the driver picked in the app: the
--  offer's id, the two instants Reidey holds for it, and the two addresses.
--  This file stores that reference and links the note to the one Fahrtenbuch
--  trip it names, when the match is certain. Everything else stays PR 1's.
--
--  Decisions (brief of 08.12.2026, section 2; the owner may change any of them
--  and each is one constant or one line here):
--    D1  the tolerance is 120 seconds, written once in
--        app_private.note_trip_autolink_tolerance(), which the match and the
--        import's pre-filter both call; the kit asserts 119 s links and 121 s
--        not, through the import path as well.
--    D2  the reference carries both instants. A trip matches within D1 of
--        either, on its order_transmitted_at (20261208100000), never start_at.
--        driver_note_trips.match_basis says which one matched.
--    D3  order_transmitted_at is the previous migration's.
--    D4  an automatic link has created_by NULL and link_method
--        'automatic_reidey'. A client INSERT may write 'manual' only.
--    D5  the import's RPC is gated on the page documents.
--    D6  ride_from and ride_to are kept on the note, at most 200 characters.
--    D8  the match runs at two moments only: when a note is applied, and when
--        a Fahrtenbuch import has been confirmed.
--    D9  a note that already holds a live link is left alone.
--
--  What it does:
--    1. five nullable columns on partner_note_submissions and driver_notes,
--       with CHECKs: a well-formed offer id, at least one instant when there is
--       an id, and the two addresses only with an id.
--    2. app_private.note_ride_reference_read reads the five door arguments the
--       way the ride start is read (an offset is required, the note's days are
--       the window). A reference that cannot be kept is stored as five NULLs
--       and the answer says why (ride_reference_dropped: unparseable,
--       outside_window or incomplete). It NEVER refuses the note over it.
--    3. the door public.partner_note_submission_record takes five more
--       arguments (nineteen in all), spliced from its newest definition
--       (20261206160000), the 14-argument signature dropped, service_role only.
--    4. app_private.partner_note_apply copies the columns, then asks the
--       automatic link. A failure there is swallowed: a note is never lost to it.
--    5. driver_note_trips gains link_method and match_basis. A BEFORE INSERT
--       trigger, SECURITY INVOKER, refuses a non-manual link for any API role.
--       It names nothing in app_private, as an invoker may not.
--    6. app_private.note_trip_autolink, no API grant, and
--       public.note_trip_autolink_import for the browser after an import.
--
--  The rule that makes it safe is exactly one candidate: same original driver,
--  completed, not cancelled, not simulated, not already reassigned, a vehicle
--  that does not contradict the note, an order time within D1. Two candidates,
--  none, or a pair the office removed once: nothing is linked.
--
--  Compatible with the previous release: additive, no SCHEMA_EPOCH bump. The
--  old edge code calls the door by name with fewer arguments and resolves
--  through the defaults. The kit file is tests/rls/note-trip-autolink.sql.

-- ─── 1. the columns ─────────────────────────────────────────────────────────

ALTER TABLE public.partner_note_submissions
  ADD COLUMN IF NOT EXISTS ride_offer_uuid    text,
  ADD COLUMN IF NOT EXISTS ride_ordered_at    timestamptz,
  ADD COLUMN IF NOT EXISTS ride_requested_at  timestamptz,
  ADD COLUMN IF NOT EXISTS ride_from          text,
  ADD COLUMN IF NOT EXISTS ride_to            text;

ALTER TABLE public.driver_notes
  ADD COLUMN IF NOT EXISTS ride_offer_uuid    text,
  ADD COLUMN IF NOT EXISTS ride_ordered_at    timestamptz,
  ADD COLUMN IF NOT EXISTS ride_requested_at  timestamptz,
  ADD COLUMN IF NOT EXISTS ride_from          text,
  ADD COLUMN IF NOT EXISTS ride_to            text;

ALTER TABLE public.partner_note_submissions
  ADD CONSTRAINT partner_note_submissions_ride_uuid_shape
    CHECK (ride_offer_uuid IS NULL OR ride_offer_uuid ~ '^[A-Za-z0-9-]{8,64}$'),
  ADD CONSTRAINT partner_note_submissions_ride_needs_time
    CHECK (ride_offer_uuid IS NULL OR ride_ordered_at IS NOT NULL OR ride_requested_at IS NOT NULL),
  ADD CONSTRAINT partner_note_submissions_ride_from_shape
    CHECK (ride_from IS NULL OR (ride_offer_uuid IS NOT NULL AND char_length(ride_from) <= 200)),
  ADD CONSTRAINT partner_note_submissions_ride_to_shape
    CHECK (ride_to IS NULL OR (ride_offer_uuid IS NOT NULL AND char_length(ride_to) <= 200));

ALTER TABLE public.driver_notes
  ADD CONSTRAINT driver_notes_ride_uuid_shape
    CHECK (ride_offer_uuid IS NULL OR ride_offer_uuid ~ '^[A-Za-z0-9-]{8,64}$'),
  ADD CONSTRAINT driver_notes_ride_needs_time
    CHECK (ride_offer_uuid IS NULL OR ride_ordered_at IS NOT NULL OR ride_requested_at IS NOT NULL),
  ADD CONSTRAINT driver_notes_ride_from_shape
    CHECK (ride_from IS NULL OR (ride_offer_uuid IS NOT NULL AND char_length(ride_from) <= 200)),
  ADD CONSTRAINT driver_notes_ride_to_shape
    CHECK (ride_to IS NULL OR (ride_offer_uuid IS NOT NULL AND char_length(ride_to) <= 200));

COMMENT ON COLUMN public.driver_notes.ride_offer_uuid IS
  'The id of the ride the driver picked in the partner app (Reidey''s offer). Data, never an authority: it only feeds the automatic link, which needs exactly one matching trip. 20261208110000.';
COMMENT ON COLUMN public.driver_notes.ride_ordered_at IS
  'When the partner generated the offer. Compared with fahrtenbuch_trips.order_transmitted_at. 20261208110000.';
COMMENT ON COLUMN public.driver_notes.ride_requested_at IS
  'When the passenger requested the ride. Compared like ride_ordered_at; match_basis records which one matched. 20261208110000.';

CREATE INDEX IF NOT EXISTS driver_notes_ride_reference_idx
  ON public.driver_notes (company_id, driver_id)
  WHERE ride_offer_uuid IS NOT NULL;

-- ─── 2. reading the reference at the door ───────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.note_ride_instant(
  p_text text, p_from timestamptz, p_until timestamptz,
  OUT v_instant timestamptz, OUT v_problem text)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_text IS NULL THEN
    RETURN;
  END IF;
  IF length(p_text) > 40
     OR p_text !~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}(:?\d{2})?)$' THEN
    v_problem := 'unparseable';
    RETURN;
  END IF;
  BEGIN
    v_instant := p_text::timestamptz;
  EXCEPTION WHEN data_exception THEN
    v_problem := 'unparseable';
    RETURN;
  END;
  IF v_instant < p_from OR v_instant >= p_until THEN
    v_instant := NULL;
    v_problem := 'outside_window';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.note_ride_reference_read(
  p_uuid text, p_ordered text, p_requested text, p_from text, p_to text,
  p_start_date date, p_end_date date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uuid    text := nullif(btrim(coalesce(p_uuid, '')), '');
  v_t_ord   text := nullif(btrim(coalesce(p_ordered, '')), '');
  v_t_req   text := nullif(btrim(coalesce(p_requested, '')), '');
  v_from    text := left(nullif(btrim(coalesce(p_from, '')), ''), 200);
  v_to      text := left(nullif(btrim(coalesce(p_to, '')), ''), 200);
  v_lo      timestamptz;
  v_hi      timestamptz;
  v_ord     record;
  v_req     record;
  v_dropped text;
BEGIN
  IF v_uuid IS NULL AND v_t_ord IS NULL AND v_t_req IS NULL
     AND v_from IS NULL AND v_to IS NULL THEN
    RETURN jsonb_build_object('uuid', NULL, 'ordered', NULL, 'requested', NULL,
                              'from', NULL, 'to', NULL, 'dropped', NULL);
  END IF;

  -- The same window as the ride start: the note's days, Berlin midnights.
  IF p_start_date IS NULL AND p_end_date IS NULL THEN
    v_lo := now() - interval '35 days';
    v_hi := now() + interval '1 day';
  ELSE
    v_lo := ((coalesce(p_start_date, p_end_date) - 1)::timestamp) AT TIME ZONE 'Europe/Berlin';
    v_hi := ((coalesce(p_end_date, p_start_date) + 2)::timestamp) AT TIME ZONE 'Europe/Berlin';
  END IF;

  SELECT * INTO v_ord FROM app_private.note_ride_instant(v_t_ord, v_lo, v_hi);
  SELECT * INTO v_req FROM app_private.note_ride_instant(v_t_req, v_lo, v_hi);

  IF v_uuid IS NULL THEN
    v_dropped := 'incomplete';
  ELSIF v_uuid !~ '^[A-Za-z0-9-]{8,64}$' THEN
    v_dropped := 'unparseable';
  ELSIF v_ord.v_instant IS NULL AND v_req.v_instant IS NULL THEN
    v_dropped := CASE
      WHEN 'unparseable' IN (coalesce(v_ord.v_problem, ''), coalesce(v_req.v_problem, '')) THEN 'unparseable'
      WHEN 'outside_window' IN (coalesce(v_ord.v_problem, ''), coalesce(v_req.v_problem, '')) THEN 'outside_window'
      ELSE 'incomplete' END;
  END IF;

  IF v_dropped IS NOT NULL THEN
    RETURN jsonb_build_object('uuid', NULL, 'ordered', NULL, 'requested', NULL,
                              'from', NULL, 'to', NULL, 'dropped', v_dropped);
  END IF;
  RETURN jsonb_build_object('uuid', v_uuid, 'ordered', v_ord.v_instant,
                            'requested', v_req.v_instant, 'from', v_from, 'to', v_to,
                            'dropped', NULL);
END;
$$;

REVOKE ALL ON FUNCTION app_private.note_ride_instant(text, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.note_ride_reference_read(text, text, text, text, text, date, date)
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── 3. the links: method and basis, and the guard ──────────────────────────

ALTER TABLE public.driver_note_trips
  ADD COLUMN IF NOT EXISTS link_method text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS match_basis text;

ALTER TABLE public.driver_note_trips
  ADD CONSTRAINT driver_note_trips_link_method_values
    CHECK (link_method IN ('manual', 'automatic_reidey')),
  ADD CONSTRAINT driver_note_trips_match_basis_values
    CHECK (match_basis IS NULL OR match_basis IN ('ordered_at', 'requested_at')),
  ADD CONSTRAINT driver_note_trips_basis_iff_automatic
    CHECK ((link_method = 'manual') IS NOT DISTINCT FROM (match_basis IS NULL));

COMMENT ON COLUMN public.driver_note_trips.link_method IS
  'manual: the office linked it by a click. automatic_reidey: the import or the note''s arrival matched exactly one trip (created_by is NULL). Only the database writes the second. 20261208110000.';

-- SECURITY INVOKER on purpose: current_user is the API role for a client and
-- the function owner for the definer functions that link, which is the whole
-- test. It names nothing in app_private.
CREATE OR REPLACE FUNCTION public.driver_note_trips_guard_link_method()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated', 'service_role')
     AND (TG_OP = 'INSERT' AND NEW.link_method IS DISTINCT FROM 'manual'
          OR TG_OP = 'UPDATE' AND (NEW.link_method IS DISTINCT FROM OLD.link_method
                                   OR NEW.match_basis IS DISTINCT FROM OLD.match_basis)) THEN
    RAISE EXCEPTION 'Nur das System legt einen automatischen Verweis an.'
      USING ERRCODE = '42501', HINT = 'link_method_reserved';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.driver_note_trips_guard_link_method() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.driver_note_trips_guard_link_method() TO authenticated, service_role;

DROP TRIGGER IF EXISTS driver_note_trips_guard_link_method ON public.driver_note_trips;
CREATE TRIGGER driver_note_trips_guard_link_method
  BEFORE INSERT OR UPDATE ON public.driver_note_trips
  FOR EACH ROW EXECUTE FUNCTION public.driver_note_trips_guard_link_method();
ALTER TABLE public.driver_note_trips ENABLE ALWAYS TRIGGER driver_note_trips_guard_link_method;

-- ─── 4. the automatic link ──────────────────────────────────────────────────

-- D1. The one place the tolerance is written. The match and the import's
-- pre-filter both read it, so the filter can never be narrower than the match.
-- LANGUAGE plpgsql with a fixed search_path, so the planner never folds it away.
CREATE OR REPLACE FUNCTION app_private.note_trip_autolink_tolerance()
RETURNS interval
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN make_interval(secs => 120);
END;
$$;

REVOKE ALL ON FUNCTION app_private.note_trip_autolink_tolerance()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app_private.note_trip_autolink(
  p_company_id uuid, p_note_ids uuid[], p_import_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  -- D1. Read from app_private.note_trip_autolink_tolerance(), which the import
  -- reads too; tests/rls/note-trip-autolink.sql asserts that 119 seconds link
  -- and 121 do not, through the match and through the import.
  v_iv      interval := app_private.note_trip_autolink_tolerance();
  v_linked  integer;
  v_skipped jsonb;
BEGIN
  IF p_company_id IS NULL OR p_note_ids IS NULL THEN
    RAISE EXCEPTION 'invalid argument' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  WITH asked AS (
    SELECT n.id, n.driver_id, n.car_id,
           n.ride_ordered_at AS ro, n.ride_requested_at AS rr,
           app_private.plate_key(c.kennzeichen) AS a_plate_key,
           EXISTS (SELECT 1 FROM public.driver_note_trips l
                    WHERE l.note_id = n.id AND l.removed_at IS NULL) AS has_live
      FROM public.driver_notes n
      LEFT JOIN public.cars c ON c.id = n.car_id AND c.company_id = n.company_id
     WHERE n.company_id = p_company_id AND n.id = ANY (p_note_ids)
  ),
  cand AS (
    SELECT a.id AS note_id, t.id AS trip_id,
           CASE WHEN a.ro IS NOT NULL
                     AND t.order_transmitted_at BETWEEN a.ro - v_iv AND a.ro + v_iv
                THEN 'ordered_at' ELSE 'requested_at' END AS basis
      FROM asked a
      JOIN public.fahrtenbuch_trips t
        ON t.company_id = p_company_id
       AND t.original_driver_id = a.driver_id
       AND t.order_transmitted_at IS NOT NULL
       AND ((a.ro IS NOT NULL AND t.order_transmitted_at BETWEEN a.ro - v_iv AND a.ro + v_iv)
         OR (a.rr IS NOT NULL AND t.order_transmitted_at BETWEEN a.rr - v_iv AND a.rr + v_iv))
     WHERE NOT a.has_live
       AND (p_import_id IS NULL OR t.import_id = p_import_id)
       AND NOT t.is_canceled
       AND t.trip_status = 'completed'
       AND NOT t.is_simulated
       AND t.assigned_driver_id IS NOT DISTINCT FROM t.original_driver_id
       AND (a.car_id IS NULL
            OR t.car_id = a.car_id
            OR (t.car_id IS NULL
                AND (app_private.plate_key(t.car_identifier) IS NULL
                     OR a.a_plate_key IS NULL
                     OR app_private.plate_key(t.car_identifier) = a.a_plate_key)))
  ),
  per0 AS (
    SELECT a.id, a.has_live, (a.ro IS NULL AND a.rr IS NULL) AS no_time,
           count(c.trip_id) AS n,
           (array_agg(c.trip_id))[1] AS trip_id,
           (array_agg(c.basis))[1] AS basis
      FROM asked a LEFT JOIN cand c ON c.note_id = a.id
     GROUP BY a.id, a.has_live, a.ro, a.rr
  ),
  per AS (
    SELECT p0.*,
           EXISTS (SELECT 1 FROM public.driver_note_trips r
                    WHERE r.note_id = p0.id AND r.trip_id = p0.trip_id
                      AND r.removed_at IS NOT NULL) AS was_removed
      FROM per0 p0
  ),
  ins AS (
    INSERT INTO public.driver_note_trips
           (company_id, note_id, trip_id, created_by, link_method, match_basis)
    SELECT p_company_id, p.id, p.trip_id, NULL, 'automatic_reidey', p.basis
      FROM per p
     WHERE NOT p.has_live AND NOT p.no_time AND p.n = 1 AND NOT p.was_removed
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM ins)::integer,
         coalesce((SELECT jsonb_object_agg(r.reason, r.cnt)
                     FROM (SELECT x.reason, count(*) AS cnt
                             FROM (SELECT CASE
                                     WHEN p.has_live THEN 'already_linked'
                                     WHEN p.no_time THEN 'no_order_time'
                                     WHEN p.n = 0 THEN 'no_candidate'
                                     WHEN p.n > 1 THEN 'ambiguous'
                                     WHEN p.was_removed THEN 'previously_removed'
                                   END AS reason FROM per p) x
                            WHERE x.reason IS NOT NULL GROUP BY x.reason) r),
                  '{}'::jsonb)
    INTO v_linked, v_skipped;

  RETURN jsonb_build_object('linked', v_linked, 'skipped', v_skipped);
END;
$$;

COMMENT ON FUNCTION app_private.note_trip_autolink(uuid, uuid[], uuid) IS
  'Links each listed note to the one Fahrtenbuch trip its Reidey reference names (same original driver, completed, order time within 120 s of either instant, vehicle not contradicting), and to nothing when there are none, several, or the office removed that pair once. No API grant: called by the note apply and by note_trip_autolink_import. 20261208110000.';

REVOKE ALL ON FUNCTION app_private.note_trip_autolink(uuid, uuid[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.note_trip_autolink_import(p_import_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  -- D1. The same function the match reads: this is a pre-filter and must never
  -- be narrower than the match.
  c_tolerance constant interval := app_private.note_trip_autolink_tolerance();
  v_company   uuid := public.get_active_company_id();
  v_import_co uuid;
  v_lo        timestamptz;
  v_hi        timestamptz;
  v_notes     uuid[];
  v_note      uuid;
  v_one       jsonb;
  v_linked    integer := 0;
  v_skipped   jsonb := '{}'::jsonb;
  v_failed    jsonb := '[]'::jsonb;
  v_reason    record;
BEGIN
  IF p_import_id IS NULL THEN
    RAISE EXCEPTION 'invalid argument' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  SELECT i.company_id INTO v_import_co FROM public.fahrtenbuch_imports i WHERE i.id = p_import_id;
  IF v_company IS NULL OR v_import_co IS DISTINCT FROM v_company THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF NOT public.current_role_permits('documents', true) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  SELECT min(t.order_transmitted_at), max(t.order_transmitted_at) INTO v_lo, v_hi
    FROM public.fahrtenbuch_trips t
   WHERE t.import_id = p_import_id AND t.company_id = v_company;
  IF v_lo IS NOT NULL THEN
    SELECT array_agg(n.id) INTO v_notes
      FROM public.driver_notes n
     WHERE n.company_id = v_company
       AND n.ride_offer_uuid IS NOT NULL
       AND ((n.ride_ordered_at BETWEEN v_lo - c_tolerance AND v_hi + c_tolerance)
         OR (n.ride_requested_at BETWEEN v_lo - c_tolerance AND v_hi + c_tolerance))
       AND NOT EXISTS (SELECT 1 FROM public.driver_note_trips l
                        WHERE l.note_id = n.id AND l.removed_at IS NULL);
  END IF;
  IF v_notes IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'notes', 0, 'linked', 0, 'skipped', '{}'::jsonb, 'failed', '[]'::jsonb);
  END IF;

  -- One note per subtransaction: a raise on one note is reported for that note
  -- and never strands the notes after it. The failure carries the HINT, or the
  -- SQLSTATE when there is none, and never the message.
  FOREACH v_note IN ARRAY v_notes LOOP
    BEGIN
      v_one := app_private.note_trip_autolink(v_company, ARRAY[v_note], p_import_id);
      v_linked := v_linked + (v_one ->> 'linked')::integer;
      FOR v_reason IN SELECT key, value FROM jsonb_each_text(v_one -> 'skipped') LOOP
        v_skipped := v_skipped || jsonb_build_object(
          v_reason.key, coalesce((v_skipped ->> v_reason.key)::integer, 0) + v_reason.value::integer);
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      DECLARE v_hint text; v_state text;
      BEGIN
        GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
        v_failed := v_failed || jsonb_build_object('note_id', v_note, 'hint', coalesce(nullif(v_hint, ''), v_state));
      END;
    END;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'notes', cardinality(v_notes), 'linked', v_linked,
                            'skipped', v_skipped, 'failed', v_failed);
END;
$$;

COMMENT ON FUNCTION public.note_trip_autolink_import(uuid) IS
  'After a Fahrtenbuch import: links the company''s waiting notes that name a ride in that import. Asks the active company and the documents page itself; a refusal is a return value. One note failing does not stop the next: it is answered in `failed` with its hint. 20261208110000.';

REVOKE ALL ON FUNCTION public.note_trip_autolink_import(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.note_trip_autolink_import(uuid) TO authenticated;

-- ─── 5. the door reads the reference ────────────────────────────────────────

DO $do$
DECLARE
  v_def text;
  v_old text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'partner_note_submission_record';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'partner_note_submission_record is not defined';
  END IF;
  v_def := replace(v_def, chr(13), '');

  v_old := 'p_ride_start_at text DEFAULT NULL::text)';
  v_new := 'p_ride_start_at text DEFAULT NULL::text, p_ride_offer_uuid text DEFAULT NULL::text, '
        || 'p_ride_ordered_at text DEFAULT NULL::text, p_ride_requested_at text DEFAULT NULL::text, '
        || 'p_ride_from text DEFAULT NULL::text, p_ride_to text DEFAULT NULL::text)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door signature anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := '  v_ride_until   timestamptz;';
  v_new := v_old || E'\n' || '  v_rr           jsonb;';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door declaration anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := '  -- The driver comes from our own confirmed link, never from the request.';
  v_new := '  -- The ride the driver picked (20261208110000): kept whole or dropped whole,' || E'\n'
        || '  -- and never a reason to refuse the note.' || E'\n'
        || '  v_rr := app_private.note_ride_reference_read(p_ride_offer_uuid, p_ride_ordered_at,' || E'\n'
        || '                                               p_ride_requested_at, p_ride_from, p_ride_to,' || E'\n'
        || '                                               p_start_date, p_end_date);' || E'\n'
        || E'\n' || v_old;
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door driver-comment anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := 'raw_payload, vehicle_plate, ride_start_at)';
  v_new := 'raw_payload, vehicle_plate, ride_start_at,' || E'\n'
        || '          ride_offer_uuid, ride_ordered_at, ride_requested_at, ride_from, ride_to)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door insert column anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := 'p_raw_payload, v_plate, v_ride_start)';
  v_new := 'p_raw_payload, v_plate, v_ride_start,' || E'\n'
        || '          v_rr->>''uuid'', (v_rr->>''ordered'')::timestamptz, (v_rr->>''requested'')::timestamptz,' || E'\n'
        || '          v_rr->>''from'', v_rr->>''to'')';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door insert value anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := 'jsonb_build_object(''ride_start_at_dropped'', v_ride_dropped) END;';
  v_new := 'jsonb_build_object(''ride_start_at_dropped'', v_ride_dropped) END' || E'\n'
        || '    || CASE WHEN v_rr->>''dropped'' IS NULL THEN ''{}''::jsonb' || E'\n'
        || '            ELSE jsonb_build_object(''ride_reference_dropped'', v_rr->>''dropped'') END;';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door answer anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  DROP FUNCTION public.partner_note_submission_record(
    uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text);

  EXECUTE v_def;
END;
$do$;

COMMENT ON FUNCTION public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text, text, text, text, text, text) IS
  'Records one note a partner''s driver submitted and, for a linked driver, '
  'applies it on arrival. Service role only. p_ride_start_at is the start of '
  'the ride the note is about; p_ride_offer_uuid, p_ride_ordered_at, '
  'p_ride_requested_at, p_ride_from and p_ride_to are the ride the driver '
  'picked. Anything unreadable or outside the note''s days is stored NULL and '
  'answered (ride_start_at_dropped, ride_reference_dropped), never refused. '
  'Idempotent on (company, partner, external_submission_id). 20261208110000.';

REVOKE ALL ON FUNCTION public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text, text, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text, text, text, text, text, text)
  TO service_role;

-- ─── 6. the apply copies it and asks the link ───────────────────────────────

DO $do$
DECLARE
  v_def text;
  v_old text;
  v_new text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'app_private' AND p.proname = 'partner_note_apply';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'partner_note_apply is not defined';
  END IF;
  v_def := replace(v_def, chr(13), '');

  v_old := 'end_date, car_id, ride_start_at)';
  v_new := 'end_date, car_id, ride_start_at,' || E'\n'
        || '          ride_offer_uuid, ride_ordered_at, ride_requested_at, ride_from, ride_to)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the apply column anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := 'v_car, v_row.ride_start_at)';
  v_new := 'v_car, v_row.ride_start_at,' || E'\n'
        || '          v_row.ride_offer_uuid, v_row.ride_ordered_at, v_row.ride_requested_at,' || E'\n'
        || '          v_row.ride_from, v_row.ride_to)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the apply value anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := '  RETURN jsonb_build_object(''applied'', true, ''note_id'', v_note);';
  v_new := '  -- The ride the driver picked may already be in the Fahrtenbuch. A failure' || E'\n'
        || '  -- here must never cost the note, so it is swallowed (20261208110000).' || E'\n'
        || '  IF v_row.ride_offer_uuid IS NOT NULL THEN' || E'\n'
        || '    BEGIN' || E'\n'
        || '      PERFORM app_private.note_trip_autolink(v_row.company_id, ARRAY[v_note], NULL);' || E'\n'
        || '    EXCEPTION WHEN OTHERS THEN' || E'\n'
        || '      NULL;' || E'\n'
        || '    END;' || E'\n'
        || '  END IF;' || E'\n'
        || E'\n' || v_old;
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the apply return anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  EXECUTE v_def;
END;
$do$;

REVOKE ALL ON FUNCTION app_private.partner_note_apply(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── 7. self-check ──────────────────────────────────────────────────────────

DO $do$
DECLARE
  v_n    int;
  v_def  text;
  v_miss text[] := '{}';
  v_frag text;
  v_door constant text :=
    'public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text, text, text, text, text, text)';
BEGIN
  -- 1. ten nullable columns, no default.
  SELECT count(*) INTO v_n FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name IN ('partner_note_submissions', 'driver_notes')
     AND column_name IN ('ride_offer_uuid', 'ride_ordered_at', 'ride_requested_at', 'ride_from', 'ride_to')
     AND is_nullable = 'YES' AND column_default IS NULL;
  IF v_n <> 10 THEN
    RAISE EXCEPTION 'ride-reference self-check 1: % of the ten columns have the expected shape', v_n;
  END IF;

  -- 2. one door, nineteen arguments, definer, fixed search_path, service_role alone.
  SELECT count(*) INTO v_n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'partner_note_submission_record';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'ride-reference self-check 2: % signatures of the door, expected 1', v_n;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname = 'partner_note_submission_record'
                    AND p.pronargs = 19 AND p.prosecdef
                    AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
                                 WHERE c LIKE 'search_path=%')) THEN
    RAISE EXCEPTION 'ride-reference self-check 2: the door is not a 19-argument SECURITY DEFINER with a fixed search_path';
  END IF;
  IF has_function_privilege('anon', v_door, 'EXECUTE')
     OR has_function_privilege('authenticated', v_door, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_door, 'EXECUTE') THEN
    RAISE EXCEPTION 'ride-reference self-check 2: the door is not service_role''s alone';
  END IF;

  -- 3. the door kept everything 20261206160000 put in it.
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'partner_note_submission_record';
  FOREACH v_frag IN ARRAY ARRAY[
    '= ANY (c_transferable)', 'note_type_not_transferable', 'note_behavior_for(v_type)',
    'app_private.plate_key(v_plate)', 'vehicle_required', 'invalid_vehicle_plate',
    'PERFORM app_private.partner_note_apply(v_row.id)', 'public.partner_driver_links',
    'ON CONFLICT (company_id, partner, external_submission_id) DO NOTHING',
    'raw_payload, vehicle_plate, ride_start_at,', 'v_plate, v_ride_start,',
    '(Z|[+-]\d{2}(:?\d{2})?)$', 'EXCEPTION WHEN data_exception',
    'ride_start_at_dropped', 'interval ''35 days''', 'AT TIME ZONE ''Europe/Berlin''',
    'v_ride_start < v_ride_from OR v_ride_start >= v_ride_until',
    'app_private.note_ride_reference_read(', 'ride_reference_dropped'
  ] LOOP
    IF position(v_frag IN v_def) = 0 THEN v_miss := v_miss || ('door:' || v_frag); END IF;
  END LOOP;
  IF v_def ~ 'RAISE EXCEPTION[^;]*ride_(offer|ordered|requested|from|to)' THEN
    v_miss := v_miss || 'door: a RAISE names the ride reference'::text;
  END IF;

  -- 4. the apply copies the columns, asks the link, and kept the earlier splices.
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'app_private' AND p.proname = 'partner_note_apply';
  FOREACH v_frag IN ARRAY ARRAY[
    'v_row.ride_from, v_row.ride_to)', 'app_private.note_trip_autolink(v_row.company_id',
    'v_car, v_row.ride_start_at,', 'app_private.plate_key(v_row.vehicle_plate)',
    'cardinality(v_cars) = 1', 'note_behavior_for(v_row.note_type)', 'driver_not_linked', 'FOR UPDATE'
  ] LOOP
    IF position(v_frag IN v_def) = 0 THEN v_miss := v_miss || ('apply:' || v_frag); END IF;
  END LOOP;
  IF has_function_privilege('service_role', 'app_private.partner_note_apply(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.partner_note_apply(uuid)', 'EXECUTE') THEN
    v_miss := v_miss || 'apply: callable by an API role'::text;
  END IF;

  -- 5. the autolink: no API grant, the tolerance written once, the rules present.
  IF has_function_privilege('anon', 'app_private.note_trip_autolink(uuid, uuid[], uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.note_trip_autolink(uuid, uuid[], uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.note_trip_autolink(uuid, uuid[], uuid)', 'EXECUTE') THEN
    v_miss := v_miss || 'autolink: callable by an API role'::text;
  END IF;
  SELECT p.prosrc INTO v_def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'app_private' AND p.proname = 'note_trip_autolink';
  FOREACH v_frag IN ARRAY ARRAY[
    'app_private.note_trip_autolink_tolerance()', 'NOT t.is_canceled', 'NOT t.is_simulated',
    't.trip_status = ''completed''', 't.original_driver_id = a.driver_id',
    't.assigned_driver_id IS NOT DISTINCT FROM t.original_driver_id',
    'r.removed_at IS NOT NULL', 'l.removed_at IS NULL', '''automatic_reidey''', 'p.n = 1'
  ] LOOP
    IF position(v_frag IN v_def) = 0 THEN v_miss := v_miss || ('autolink:' || v_frag); END IF;
  END LOOP;

  -- 5b. the tolerance is written once, in one function no API role can execute,
  -- and both the match and the import read it.
  SELECT p.prosrc INTO v_def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'app_private' AND p.proname = 'note_trip_autolink_tolerance';
  IF v_def IS NULL OR position('secs => 120' IN v_def) = 0 THEN
    v_miss := v_miss || 'tolerance: function missing or not 120 seconds'::text;
  END IF;
  IF has_function_privilege('anon', 'app_private.note_trip_autolink_tolerance()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.note_trip_autolink_tolerance()', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.note_trip_autolink_tolerance()', 'EXECUTE') THEN
    v_miss := v_miss || 'tolerance: callable by an API role'::text;
  END IF;
  SELECT p.prosrc INTO v_def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'note_trip_autolink_import';
  IF position('app_private.note_trip_autolink_tolerance()' IN v_def) = 0
     OR v_def ~ '\d+ seconds' OR position('EXCEPTION WHEN OTHERS' IN v_def) = 0 THEN
    v_miss := v_miss || 'import: no shared tolerance, a literal one, or no per-note subtransaction'::text;
  END IF;

  -- 6. the import function: definer, fixed search_path, authenticated only.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname = 'note_trip_autolink_import'
                    AND p.prosecdef
                    AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
                                 WHERE c LIKE 'search_path=%')) THEN
    v_miss := v_miss || 'import: not a SECURITY DEFINER with a fixed search_path'::text;
  END IF;
  IF has_function_privilege('anon', 'public.note_trip_autolink_import(uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.note_trip_autolink_import(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.note_trip_autolink_import(uuid)', 'EXECUTE') THEN
    v_miss := v_miss || 'import: not authenticated''s alone'::text;
  END IF;
  SELECT p.prosrc INTO v_def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'note_trip_autolink_import';
  FOREACH v_frag IN ARRAY ARRAY[
    'public.get_active_company_id()', 'current_role_permits(''documents'', true)',
    '''not_found''', '''not_authorized'''
  ] LOOP
    IF position(v_frag IN v_def) = 0 THEN v_miss := v_miss || ('import:' || v_frag); END IF;
  END LOOP;

  -- 7. the guard: an invoker that names no private schema.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname = 'driver_note_trips_guard_link_method'
                    AND NOT p.prosecdef) THEN
    v_miss := v_miss || 'guard: not a SECURITY INVOKER'::text;
  END IF;
  SELECT p.prosrc INTO v_def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'driver_note_trips_guard_link_method';
  IF v_def ~* 'app_private' THEN v_miss := v_miss || 'guard: names app_private'::text; END IF;
  -- the guard fires on both events (a client may not flip a link's method later)
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                  WHERE t.tgrelid = 'public.driver_note_trips'::regclass
                    AND t.tgname = 'driver_note_trips_guard_link_method'
                    AND (t.tgtype & 4) <> 0 AND (t.tgtype & 16) <> 0 AND (t.tgtype & 2) <> 0
                    AND t.tgenabled = 'A') THEN
    v_miss := v_miss || 'guard: not BEFORE INSERT OR UPDATE, always enabled'::text;
  END IF;

  IF array_length(v_miss, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'ride-reference self-check: %', array_to_string(v_miss, ', ');
  END IF;
END;
$do$;
