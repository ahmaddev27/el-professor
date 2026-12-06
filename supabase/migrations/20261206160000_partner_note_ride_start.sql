-- ═══════════════════════════════════════════════════════════════════════════
--  The ride a driver note names, and the trips the office may confirm for it
--  (protected trips, PR 3 of 3, the El-Professor half; 06.12.2026)
-- ═══════════════════════════════════════════════════════════════════════════
--
--  The owner's answer (12): the driver app lets the driver give the start of
--  the ride an incident happened on, at the time of the event. The app knows no
--  Fahrtenbuch trip id, so a wall-clock instant is the bridge, and after the
--  month's import the Notes page PROPOSES the trips that fit it. The office
--  confirms by a click through PR 1's dialog. Nothing links a trip on its own.
--
--  What this file does:
--
--    1. `ride_start_at timestamptz` on `partner_note_submissions` and on
--       `driver_notes`. Nullable, no default, no CHECK. Not `occurred_at`: that
--       column already exists on driver_notes and means the moment of the event
--       (20261022150000), which is not the moment the ride began. Not in the
--       provenance guard's lists either (`c_kept` / `c_reviewed`), and that
--       is deliberate: it is a derived hint written once, at insert, by the
--       apply, not the note's content, and the Notes page's save names its
--       columns and never this one. Accepted with it: a direct PATCH of the
--       column through driver_notes' own update policy is not logged in the
--       provenance and resets no review. Nothing is decided by the column: it
--       only ever proposes trips the office confirms.
--
--    2. The door, `public.partner_note_submission_record`, takes a fourteenth
--       argument `p_ride_start_at text DEFAULT NULL`. Text, so a bad value is
--       an answer and not a cast error. Spliced from the catalogue with a
--       unique-anchor check per edit, the 13-argument signature dropped, the
--       grants restated: service_role alone.
--         * Read only when it is an ISO-8601 instant WITH an explicit offset
--           (Z, +hh, +hhmm or +hh:mm). A wall time with no offset is a
--           different instant in every zone, so it is not guessed.
--         * It must fall inside the note's days: from Berlin midnight of the
--           day before start_date to Berlin midnight two days after
--           coalesce(end_date, start_date), the upper end exclusive. With no
--           dates at all, from now() - 35 days to now() + 1 day. The 35 days
--           are the default of the brief of 06.12.2026 (a month and a few days
--           of delay), not a number the owner gave; changing it is one
--           constant here and its probe in the kit.
--         * A value that cannot be read, or lies outside, NEVER refuses the
--           note (13.10.2026: the driver is responsible, and a note is not
--           lost over a detail). The note lands, the column is NULL, and the
--           answer carries `ride_start_at_dropped`: `unparseable` or
--           `outside_window`. The intake writes that into its log line.
--         * A retry of the same submission writes nothing and answers as
--           before, without the key.
--
--    3. The apply, `app_private.partner_note_apply`, copies the column one to
--       one into the driver_notes row it writes. It is the only apply, called
--       on arrival and when a link is confirmed later (20261127120000), so the
--       copy covers both.
--
--    4. `public.note_trip_proposals(p_note_ids, p_window_minutes, p_limit)`,
--       the read model the Notes page asks once for every visible note.
--       SECURITY INVOKER: the caller's own policies on driver_notes, cars,
--       fahrtenbuch_trips and driver_note_trips are the tenant boundary, and
--       it names nothing in app_private (an invoker may not; see CLAUDE.md).
--       A note is asked only when it has ride_start_at and no live link. A
--       trip is proposed when it is of the same company, its ORIGINAL driver
--       is the note's driver, its start_at lies within the window either side
--       (edges included), it is a completed ride (not cancelled, and
--       trip_status 'completed': a row of unknown status, as a file with no
--       status column gives, and a declined order are not proposed; the
--       manual picker still lists them), it is not simulated, and the
--       vehicle does not contradict the note:
--         same_car    the trip's car_id is the note's car_id;
--         same_plate  the trip has no car_id and its car_identifier carries
--                     the note's car's plate, compared by the key
--                     app_private.plate_key computes, written out here;
--         unchecked   the note names no car, or the trip carries no readable
--                     plate, or the note's car has none.
--       A trip whose car_id is another car, or whose plate is another plate,
--       is not proposed. Ordered by the distance in seconds, at most p_limit
--       per note. A trip an applied run already moved IS returned, with the
--       columns protectableTripProblem() reads, so the dialog shows it
--       disabled with PR 1's reason. `previously_removed` says a removed link
--       of this note named the trip once; it does not suppress the proposal.
--       At most 100 note ids, a window of 1 to 1440 minutes and a limit of 1
--       to 50; anything else raises 22023.
--
--  Nothing here creates a driver_note_trips row. The only writer stays PR 1's
--  link action, on a click (the 27.11.2026 driver-link rule: a similar value
--  never links). No new table, no SCHEMA_EPOCH bump, no new page_key. A
--  rollback is safe: the old edge code calls the door by name without the new
--  argument and resolves through its DEFAULT.
--
--  The kit file is tests/rls/partner-note-ride-start.sql.

-- ─── 1. the columns ─────────────────────────────────────────────────────────

ALTER TABLE public.partner_note_submissions
  ADD COLUMN IF NOT EXISTS ride_start_at timestamptz;

COMMENT ON COLUMN public.partner_note_submissions.ride_start_at IS
  'When the ride the note is about began, as the driver gave it in the partner''s app. '
  'NULL when absent, unreadable or outside the note''s days (the door answers '
  'ride_start_at_dropped then). Data, never an authority: it only proposes trips. 20261206160000.';

ALTER TABLE public.driver_notes
  ADD COLUMN IF NOT EXISTS ride_start_at timestamptz;

COMMENT ON COLUMN public.driver_notes.ride_start_at IS
  'When the ride the note is about began, according to the driver (copied from the '
  'partner submission by app_private.partner_note_apply). Not occurred_at, which is the '
  'moment of the event. Used only by public.note_trip_proposals; the office confirms '
  'every link. 20261206160000.';

-- ─── 2. the door reads it ───────────────────────────────────────────────────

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

  -- the new last argument
  v_old := 'p_vehicle_plate text DEFAULT NULL::text)';
  v_new := 'p_vehicle_plate text DEFAULT NULL::text, p_ride_start_at text DEFAULT NULL::text)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door signature anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  -- the declarations
  v_old := '  v_plate    text;';
  v_new := v_old || E'\n'
        || '  v_ride_text    text;' || E'\n'
        || '  v_ride_start   timestamptz;' || E'\n'
        || '  v_ride_dropped text;' || E'\n'
        || '  v_ride_from    timestamptz;' || E'\n'
        || '  v_ride_until   timestamptz;';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door declaration anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  -- the reading, once the dates are known to be a valid range
  v_old := '  -- The driver comes from our own confirmed link, never from the request.';
  v_new := '  -- The ride''s start as the driver gave it (20261206160000). Data, never an' || E'\n'
        || '  -- authority: it only ever proposes trips the office confirms. A value' || E'\n'
        || '  -- that cannot be read, or lies outside the note''s days, never refuses' || E'\n'
        || '  -- the note: it is stored NULL and the answer says why. An offset is' || E'\n'
        || '  -- required, because a bare wall time is a different instant in every zone.' || E'\n'
        || '  v_ride_text := nullif(btrim(coalesce(p_ride_start_at, '''')), '''');' || E'\n'
        || '  IF v_ride_text IS NOT NULL THEN' || E'\n'
        || '    IF length(v_ride_text) > 40' || E'\n'
        || '       OR v_ride_text !~ ''^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}(:?\d{2})?)$'' THEN' || E'\n'
        || '      v_ride_dropped := ''unparseable'';' || E'\n'
        || '    ELSE' || E'\n'
        || '      BEGIN' || E'\n'
        || '        v_ride_start := v_ride_text::timestamptz;' || E'\n'
        || '      EXCEPTION WHEN data_exception THEN' || E'\n'
        || '        v_ride_dropped := ''unparseable'';' || E'\n'
        || '      END;' || E'\n'
        || '    END IF;' || E'\n'
        || '    IF v_ride_start IS NOT NULL THEN' || E'\n'
        || '      IF p_start_date IS NULL AND p_end_date IS NULL THEN' || E'\n'
        || '        v_ride_from  := now() - interval ''35 days'';' || E'\n'
        || '        v_ride_until := now() + interval ''1 day'';' || E'\n'
        || '      ELSE' || E'\n'
        || '        v_ride_from  := ((coalesce(p_start_date, p_end_date) - 1)::timestamp)' || E'\n'
        || '                          AT TIME ZONE ''Europe/Berlin'';' || E'\n'
        || '        v_ride_until := ((coalesce(p_end_date, p_start_date) + 2)::timestamp)' || E'\n'
        || '                          AT TIME ZONE ''Europe/Berlin'';' || E'\n'
        || '      END IF;' || E'\n'
        || '      IF v_ride_start < v_ride_from OR v_ride_start >= v_ride_until THEN' || E'\n'
        || '        v_ride_start   := NULL;' || E'\n'
        || '        v_ride_dropped := ''outside_window'';' || E'\n'
        || '      END IF;' || E'\n'
        || '    END IF;' || E'\n'
        || '  END IF;' || E'\n'
        || E'\n' || v_old;
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door driver-comment anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  -- the insert
  v_old := 'raw_payload, vehicle_plate)';
  v_new := 'raw_payload, vehicle_plate, ride_start_at)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door insert column anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := '          p_raw_payload, v_plate)';
  v_new := '          p_raw_payload, v_plate, v_ride_start)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door insert value anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  -- the answer of a new submission says what was dropped; a retry's does not
  v_old := '    ''ok'', true, ''duplicate'', false,' || E'\n'
        || '    ''submission_id'', v_row.id, ''status'', v_row.status, ''driver_id'', v_row.driver_id);';
  v_new := '    ''ok'', true, ''duplicate'', false,' || E'\n'
        || '    ''submission_id'', v_row.id, ''status'', v_row.status, ''driver_id'', v_row.driver_id)' || E'\n'
        || '    || CASE WHEN v_ride_dropped IS NULL THEN ''{}''::jsonb' || E'\n'
        || '            ELSE jsonb_build_object(''ride_start_at_dropped'', v_ride_dropped) END;';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the door answer anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  -- A new signature: the old function goes, so there is exactly one door.
  DROP FUNCTION public.partner_note_submission_record(
    uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text);

  EXECUTE v_def;
END;
$do$;

COMMENT ON FUNCTION public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text) IS
  'Records one note a partner''s driver submitted and, for a linked driver, '
  'applies it on arrival. Service role only: the table has no INSERT policy, '
  'deliberately. All ten note types may cross (an allow-list). A type that '
  'derives must_include_in_plan must name the vehicle (vehicle_required). '
  'p_ride_start_at is the start of the ride the note is about, an ISO instant '
  'with an offset inside the note''s days; anything else is stored NULL and '
  'answered as ride_start_at_dropped, never refused (20261206160000). '
  'Idempotent on (company, partner, external_submission_id). The driver is '
  'resolved from our own confirmed link, the planning behaviour from the type.';

REVOKE ALL ON FUNCTION public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text)
  TO service_role;

-- ─── 3. the apply copies it ─────────────────────────────────────────────────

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

  v_old := 'start_time, end_time, start_date, end_date, car_id)';
  v_new := 'start_time, end_time, start_date, end_date, car_id, ride_start_at)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the apply column anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  v_old := '          v_car)';
  v_new := '          v_car, v_row.ride_start_at)';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'the apply value anchor is not unique';
  END IF;
  v_def := replace(v_def, v_old, v_new);

  EXECUTE v_def;
END;
$do$;

-- CREATE OR REPLACE keeps the grants; the REVOKE is the second wall.
REVOKE ALL ON FUNCTION app_private.partner_note_apply(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── 4. the proposals ───────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.note_trip_proposals(
  p_note_ids       uuid[],
  p_window_minutes integer DEFAULT 90,
  p_limit          integer DEFAULT 10
)
RETURNS TABLE (
  note_id                    uuid,
  trip_id                    uuid,
  proposal_rank              integer,
  distance_seconds           integer,
  vehicle_match              text,
  previously_removed         boolean,
  trip_date                  date,
  start_at                   timestamptz,
  start_time                 time without time zone,
  end_time                   time without time zone,
  car_identifier             text,
  route_start                text,
  route_end                  text,
  original_driver_id         uuid,
  original_driver_name       text,
  assigned_driver_id         uuid,
  assigned_driver_name       text,
  is_canceled                boolean,
  is_simulated               boolean,
  assignment_planning_run_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
DECLARE
  -- The bounds of the argument contract. src/utils/noteTripProposals.ts holds
  -- the same three numbers and its test reads them from this file.
  c_max_notes    constant integer := 100;
  c_max_window   constant integer := 1440;
  c_max_limit    constant integer := 50;
BEGIN
  IF p_note_ids IS NULL
     OR cardinality(p_note_ids) > c_max_notes
     OR array_position(p_note_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'note ids must be a list of at most % ids', c_max_notes
      USING ERRCODE = '22023', HINT = 'invalid_note_ids';
  END IF;
  IF p_window_minutes IS NULL OR p_window_minutes < 1 OR p_window_minutes > c_max_window THEN
    RAISE EXCEPTION 'the window must be between 1 and % minutes', c_max_window
      USING ERRCODE = '22023', HINT = 'invalid_window';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > c_max_limit THEN
    RAISE EXCEPTION 'the limit must be between 1 and %', c_max_limit
      USING ERRCODE = '22023', HINT = 'invalid_limit';
  END IF;

  RETURN QUERY
  WITH asked AS (
    -- A note is asked only when it carries a ride start and no live link: a
    -- note the office already linked has its trips. The plate key is the
    -- import's (20261013130000), written out here, because an invoker may not
    -- call into the private schema.
    SELECT n.id                  AS a_note_id,
           n.company_id          AS a_company_id,
           n.driver_id           AS a_driver_id,
           n.car_id              AS a_car_id,
           n.ride_start_at       AS a_ride_start,
           CASE
             WHEN c.kennzeichen IS NULL OR btrim(c.kennzeichen) = '' THEN NULL
             WHEN lower(btrim(c.kennzeichen)) IN ('\n', 'null', 'undefined') THEN NULL
             WHEN c.kennzeichen !~ '[a-zA-ZÄÖÜäöü]' THEN NULL
             ELSE nullif(regexp_replace(lower(c.kennzeichen), '[^a-z0-9]', '', 'g'), '')
           END                   AS a_plate_key
      FROM public.driver_notes n
      LEFT JOIN public.cars c
        ON c.id = n.car_id AND c.company_id = n.company_id
     WHERE n.id = ANY (p_note_ids)
       AND n.ride_start_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.driver_note_trips l
                        WHERE l.note_id = n.id AND l.removed_at IS NULL)
  ),
  found AS (
    SELECT a.a_note_id, x.*
      FROM asked a
      CROSS JOIN LATERAL (
        SELECT t.id AS f_trip_id,
               abs(extract(epoch FROM (t.start_at - a.a_ride_start)))::integer AS f_distance,
               CASE
                 WHEN a.a_car_id IS NULL                            THEN 'unchecked'
                 WHEN t.car_id IS NOT NULL                          THEN 'same_car'
                 WHEN k.t_plate_key IS NULL OR a.a_plate_key IS NULL THEN 'unchecked'
                 ELSE 'same_plate'
               END AS f_vehicle_match,
               t.trip_date AS f_trip_date, t.start_at AS f_start_at,
               t.start_time AS f_start_time, t.end_time AS f_end_time,
               t.car_identifier AS f_car_identifier,
               t.route_start AS f_route_start, t.route_end AS f_route_end,
               t.original_driver_id AS f_original_driver_id,
               t.original_driver_name AS f_original_driver_name,
               t.assigned_driver_id AS f_assigned_driver_id,
               t.assigned_driver_name AS f_assigned_driver_name,
               t.is_canceled AS f_is_canceled, t.is_simulated AS f_is_simulated,
               t.assignment_planning_run_id AS f_run_id
          FROM public.fahrtenbuch_trips t
          CROSS JOIN LATERAL (
            SELECT CASE
                     WHEN t.car_identifier IS NULL OR btrim(t.car_identifier) = '' THEN NULL
                     WHEN lower(btrim(t.car_identifier)) IN ('\n', 'null', 'undefined') THEN NULL
                     WHEN t.car_identifier !~ '[a-zA-ZÄÖÜäöü]' THEN NULL
                     ELSE nullif(regexp_replace(lower(t.car_identifier), '[^a-z0-9]', '', 'g'), '')
                   END AS t_plate_key
          ) k
         WHERE t.company_id = a.a_company_id
           AND t.original_driver_id = a.a_driver_id
           AND t.start_at >= a.a_ride_start - make_interval(mins => p_window_minutes)
           AND t.start_at <= a.a_ride_start + make_interval(mins => p_window_minutes)
           AND NOT t.is_canceled
           AND t.trip_status = 'completed'
           AND NOT t.is_simulated
           AND (a.a_car_id IS NULL
                OR t.car_id = a.a_car_id
                OR (t.car_id IS NULL
                    AND (k.t_plate_key IS NULL
                         OR a.a_plate_key IS NULL
                         OR k.t_plate_key = a.a_plate_key)))
         ORDER BY abs(extract(epoch FROM (t.start_at - a.a_ride_start))), t.start_at, t.id
         LIMIT p_limit
      ) x
  )
  SELECT f.a_note_id,
         f.f_trip_id,
         (row_number() OVER (PARTITION BY f.a_note_id
                             ORDER BY f.f_distance, f.f_start_at, f.f_trip_id))::integer,
         f.f_distance,
         f.f_vehicle_match,
         EXISTS (SELECT 1 FROM public.driver_note_trips r
                  WHERE r.note_id = f.a_note_id AND r.trip_id = f.f_trip_id
                    AND r.removed_at IS NOT NULL),
         f.f_trip_date, f.f_start_at, f.f_start_time, f.f_end_time,
         f.f_car_identifier, f.f_route_start, f.f_route_end,
         f.f_original_driver_id, f.f_original_driver_name,
         f.f_assigned_driver_id, f.f_assigned_driver_name,
         f.f_is_canceled, f.f_is_simulated, f.f_run_id
    FROM found f
   ORDER BY f.a_note_id, f.f_distance, f.f_start_at, f.f_trip_id;
END;
$$;

COMMENT ON FUNCTION public.note_trip_proposals(uuid[], integer, integer) IS
  'Proposes, for each listed driver note with ride_start_at and no live link, the '
  'Fahrtenbuch trips of the same company whose original driver is the note''s driver, '
  'that start within p_window_minutes of the ride start and whose vehicle does not '
  'contradict the note. Never cancelled or simulated trips. Reads under the caller''s '
  'own policies (SECURITY INVOKER) and writes nothing: the office confirms every link. '
  '20261206160000.';

REVOKE ALL ON FUNCTION public.note_trip_proposals(uuid[], integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.note_trip_proposals(uuid[], integer, integer)
  TO authenticated;

-- ─── 5. self-check ──────────────────────────────────────────────────────────

DO $do$
DECLARE
  v_n     int;
  v_def   text;
  v_miss  text[] := '{}';
  v_frag  text;
  v_door  constant text :=
    'public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text)';
  v_prop  constant text := 'public.note_trip_proposals(uuid[], integer, integer)';
BEGIN
  -- 1. the two columns exist, nullable, with no default.
  SELECT count(*) INTO v_n
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND table_name IN ('partner_note_submissions', 'driver_notes')
     AND column_name = 'ride_start_at'
     AND data_type = 'timestamp with time zone'
     AND is_nullable = 'YES'
     AND column_default IS NULL;
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'ride-start self-check 1: % of the two ride_start_at columns have the expected shape', v_n;
  END IF;

  -- 2. one door, fourteen arguments, definer with a pinned search_path, and
  --    service_role alone may call it.
  SELECT count(*) INTO v_n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'partner_note_submission_record';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'ride-start self-check 2: % signatures of the door, expected 1', v_n;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname = 'partner_note_submission_record'
                    AND p.pronargs = 14 AND p.prosecdef
                    AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
                                 WHERE c LIKE 'search_path=%')) THEN
    RAISE EXCEPTION 'ride-start self-check 2: the door is not a 14-argument SECURITY DEFINER with a pinned search_path';
  END IF;
  IF has_function_privilege('anon', v_door, 'EXECUTE')
     OR has_function_privilege('authenticated', v_door, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_door, 'EXECUTE') THEN
    RAISE EXCEPTION 'ride-start self-check 2: the door is not service_role''s alone';
  END IF;

  -- 3. the door kept what earlier releases put in it, and reads the new field
  --    the way the header says: an offset required, a window, never a refusal.
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'partner_note_submission_record';
  FOREACH v_frag IN ARRAY ARRAY[
    '= ANY (c_transferable)', 'note_type_not_transferable', 'note_behavior_for(v_type)',
    'app_private.plate_key(v_plate)', 'vehicle_required', 'invalid_vehicle_plate',
    'PERFORM app_private.partner_note_apply(v_row.id)', 'public.partner_driver_links',
    'ON CONFLICT (company_id, partner, external_submission_id) DO NOTHING',
    'raw_payload, vehicle_plate, ride_start_at)', 'p_raw_payload, v_plate, v_ride_start)',
    '(Z|[+-]\d{2}(:?\d{2})?)$', 'EXCEPTION WHEN data_exception',
    '''unparseable''', '''outside_window''', 'ride_start_at_dropped',
    'interval ''35 days''', 'AT TIME ZONE ''Europe/Berlin''',
    'v_ride_start < v_ride_from OR v_ride_start >= v_ride_until'
  ] LOOP
    IF position(v_frag IN v_def) = 0 THEN v_miss := v_miss || ('door:' || v_frag); END IF;
  END LOOP;
  -- the new field is never a reason to refuse: no RAISE names it
  IF v_def ~ 'RAISE EXCEPTION[^;]*ride_start' THEN
    v_miss := v_miss || 'door: a RAISE names the ride start'::text;
  END IF;

  -- 4. the apply copies the column, and kept the earlier splices.
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'app_private' AND p.proname = 'partner_note_apply';
  FOREACH v_frag IN ARRAY ARRAY[
    'end_date, car_id, ride_start_at)', 'v_car, v_row.ride_start_at)',
    'app_private.plate_key(v_row.vehicle_plate)', 'cardinality(v_cars) = 1',
    'note_behavior_for(v_row.note_type)', 'driver_not_linked', 'FOR UPDATE'
  ] LOOP
    IF position(v_frag IN v_def) = 0 THEN v_miss := v_miss || ('apply:' || v_frag); END IF;
  END LOOP;
  IF has_function_privilege('service_role', 'app_private.partner_note_apply(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.partner_note_apply(uuid)', 'EXECUTE') THEN
    v_miss := v_miss || 'apply: callable by an API role'::text;
  END IF;

  -- 5. the read model: an invoker, stable, pinned search_path, no app_private,
  --    no write, and only authenticated may call it.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname = 'note_trip_proposals'
                    AND NOT p.prosecdef AND p.provolatile = 's'
                    AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
                                 WHERE c LIKE 'search_path=%')) THEN
    v_miss := v_miss || 'proposals: not a STABLE SECURITY INVOKER with a pinned search_path'::text;
  END IF;
  SELECT count(*) INTO v_n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'note_trip_proposals';
  IF v_n <> 1 THEN
    v_miss := v_miss || format('proposals: %s signatures', v_n);
  END IF;
  SELECT p.prosrc INTO v_def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'note_trip_proposals';
  IF v_def ~* 'app_private' THEN
    v_miss := v_miss || 'proposals: names app_private'::text;
  END IF;
  IF v_def ~* '\m(INSERT|UPDATE|DELETE|TRUNCATE)\M' THEN
    v_miss := v_miss || 'proposals: writes'::text;
  END IF;
  FOREACH v_frag IN ARRAY ARRAY[
    't.company_id = a.a_company_id', 't.original_driver_id = a.a_driver_id',
    'NOT t.is_canceled', 'NOT t.is_simulated', 'l.removed_at IS NULL',
    't.trip_status = ''completed''',
    'make_interval(mins => p_window_minutes)', 'LIMIT p_limit',
    'c_max_notes    constant integer := 100', 'c_max_window   constant integer := 1440',
    'c_max_limit    constant integer := 50'
  ] LOOP
    IF position(v_frag IN v_def) = 0 THEN v_miss := v_miss || ('proposals:' || v_frag); END IF;
  END LOOP;
  IF has_function_privilege('anon', v_prop, 'EXECUTE')
     OR has_function_privilege('service_role', v_prop, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', v_prop, 'EXECUTE') THEN
    v_miss := v_miss || 'proposals: not authenticated''s alone'::text;
  END IF;

  IF array_length(v_miss, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'ride-start self-check: %', array_to_string(v_miss, ', ');
  END IF;

  -- 6. nothing links a trip on its own. The proposal function writes nothing
  --    (5); no function in public or app_private inserts a link (the office's
  --    own insert comes from the browser, under PR 1's policies); no trigger,
  --    on any table, calls a function in any schema that inserts one; and the
  --    link table carries exactly PR 1's four triggers (its two guards and the
  --    support-session pair), so a trigger added beside them fails here.
  IF EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.pronamespace IN ('public'::regnamespace, 'app_private'::regnamespace)
       AND p.prosrc ~* 'insert\s+into\s+(public\.)?driver_note_trips'
  ) THEN
    RAISE EXCEPTION 'ride-start self-check 6: a function inserts into driver_note_trips';
  END IF;
  SELECT string_agg(DISTINCT tg.tgname || ' on ' || tg.tgrelid::regclass::text, ', ') INTO v_frag
    FROM pg_trigger tg JOIN pg_proc p ON p.oid = tg.tgfoid
   WHERE NOT tg.tgisinternal
     AND p.prosrc ~* 'insert\s+into\s+(public\.)?driver_note_trips';
  IF v_frag IS NOT NULL THEN
    RAISE EXCEPTION 'ride-start self-check 6: a trigger inserts into driver_note_trips: %', v_frag;
  END IF;
  SELECT string_agg(tg.tgname, ', ' ORDER BY tg.tgname) INTO v_frag
    FROM pg_trigger tg
   WHERE tg.tgrelid = 'public.driver_note_trips'::regclass AND NOT tg.tgisinternal;
  IF v_frag IS DISTINCT FROM
     'driver_note_trips_check_insert, driver_note_trips_guard_update, record_support_write, refuse_read_only_context_write' THEN
    RAISE EXCEPTION 'ride-start self-check 6: driver_note_trips carries the triggers %, expected PR 1''s four', v_frag;
  END IF;
END;
$do$;
