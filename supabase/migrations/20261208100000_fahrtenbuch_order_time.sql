-- ════════════════════════════════════════════════════════════════════════════
--  A trip keeps the instant of its order transmission
-- ════════════════════════════════════════════════════════════════════════════
--
--  PR 4, part 1 (see the brief of 08.12.2026). The Fahrtenbuch export has a
--  column "Uhrzeit der Auftragsuebermittlung". Until now it reached exactly two
--  places: `raw_data_json`, and `source_row_key`, which hashes it as text
--  (20261023170000 says in so many words that it reaches no column). The
--  automatic link between a driver note and a trip (part 2) matches on that
--  instant and on nothing else, never on `start_at`, so the instant gets a
--  column of its own.
--
--  What this migration does:
--
--    1. adds `fahrtenbuch_trips.order_transmitted_at timestamptz`, NULL when
--       the file held no readable full date and time;
--    2. adds the range index the per-note match scans;
--    3. adds `app_private.fahrtenbuch_order_instant(jsonb)`, the SQL twin of
--       `orderTransmissionInstant` in src/utils/fahrtenbuchImportParser.ts (the
--       one derivation the import and the Rueckkehrpflicht tab share);
--    4. BACKFILLS the stored rows through that twin, which is allowed by the
--       brief only when the twin is shown equal to the parser. It is shown in
--       the self-check below, on the cases the parser's own vitest file lists
--       (a full date and time in both spellings, an Excel date and time, a time
--       of day alone, the null marker, text, the autumn hour that repeats and the
--       spring hour that is skipped). If any case differs, this migration
--       fails and nothing is backfilled;
--    5. restates `protect_fahrtenbuch_immutable_fields` with the column added to
--       the protected list, every other column carried over in the same order.
--
--  The backfill runs BEFORE the restatement, so the old trigger (which does not
--  know the column) lets it through, and it writes only rows whose derived value
--  is not NULL. No column that was protected before changes, and no row is
--  reclassified. A row whose cell cannot be read stays NULL, which is the
--  honest answer ("no order time we can trust"), never a guess.
--
--  A time of day alone is NULL by design: it names no day, and a ride after
--  midnight would be put on the wrong one. That is the Rueckkehrpflicht tab's
--  existing rule (`orderTime` read `classifyTimestampCell`'s `datetime` only),
--  moved into the shared helper rather than changed.
--
--  If two header spellings of the column exist in one row, SQL takes the first
--  by name where the browser takes the first by position (jsonb keeps no
--  position). The files carry one such column; the case is not reachable and
--  is named here so nobody is surprised.
--
--  No SCHEMA_EPOCH bump: the column is nullable and a previous release neither
--  writes nor reads it.
-- ════════════════════════════════════════════════════════════════════════════

-- ─── 1. The column and its index ────────────────────────────────────────────

ALTER TABLE public.fahrtenbuch_trips
  ADD COLUMN IF NOT EXISTS order_transmitted_at timestamptz;

COMMENT ON COLUMN public.fahrtenbuch_trips.order_transmitted_at IS
  'The instant of the export''s "Uhrzeit der Auftragsuebermittlung" in Europe/Berlin, NULL when the file held no readable full date and time. Written once at import and immutable. What an automatic note link matches on; never start_at.';

CREATE INDEX IF NOT EXISTS fahrtenbuch_trips_order_transmitted_idx
  ON public.fahrtenbuch_trips (company_id, original_driver_id, order_transmitted_at);

-- ─── 2. The SQL twin of orderTransmissionInstant ────────────────────────────

CREATE OR REPLACE FUNCTION app_private.fahrtenbuch_order_instant(p_raw jsonb)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_zone CONSTANT text := 'Europe/Berlin';
  v_key  text;
  v_cell record;
BEGIN
  IF p_raw IS NULL OR jsonb_typeof(p_raw) <> 'object' THEN
    RETURN NULL;
  END IF;

  -- findOrderTransmissionColumn: exact, after the importer's own normalisation.
  -- The second spelling is the one where the umlaut is dropped.
  SELECT k INTO v_key
    FROM jsonb_object_keys(p_raw) AS k
   WHERE app_private.fahrtenbuch_norm(k) IN ('uhrzeitderauftragsuebermittlung', 'uhrzeitderauftragsbermittlung')
   ORDER BY k
   LIMIT 1;
  IF v_key IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_cell FROM app_private.fahrtenbuch_cell_wall(p_raw -> v_key);
  IF v_cell.kind IS DISTINCT FROM 'datetime' THEN
    RETURN NULL;
  END IF;

  RETURN (SELECT w.instant FROM app_private.fahrtenbuch_wall_to_instant(v_cell.wall, c_zone) AS w);
END;
$$;

REVOKE ALL ON FUNCTION app_private.fahrtenbuch_order_instant(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ─── 3. Prove the twin equals the parser, then backfill ─────────────────────

DO $parity$
DECLARE
  -- Each pair: the cell as the export stores it, and the UTC instant the
  -- parser's orderTransmissionInstant gives (src/utils/fahrtenbuchImportParser.test.ts
  -- lists the same cases). NULL is "unreadable".
  c_cases CONSTANT jsonb := '[
    ["2026-08-01 09:00:01.000", "2026-08-01T07:00:01+00:00"],
    ["01.08.2026 09:00:01",     "2026-08-01T07:00:01+00:00"],
    ["2026-01-15 23:50:00",     "2026-01-15T22:50:00+00:00"],
    [46235.5,                   "2026-08-01T10:00:00+00:00"],
    ["2026-10-25 02:30:00",     null],
    ["2026-03-29 02:30:00",     null],
    ["23:50:00",                null],
    ["\\N",                     null],
    ["not a time",              null],
    [true,                      null]
  ]';
  v_case  jsonb;
  v_got   timestamptz;
  v_want  timestamptz;
BEGIN
  FOR v_case IN SELECT * FROM jsonb_array_elements(c_cases) LOOP
    v_got  := app_private.fahrtenbuch_order_instant(jsonb_build_object('Uhrzeit der Auftragsübermittlung', v_case -> 0));
    v_want := CASE WHEN jsonb_typeof(v_case -> 1) = 'null' THEN NULL ELSE (v_case ->> 1)::timestamptz END;
    IF v_got IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION 'order time parity: cell % gave % where the parser gives %', v_case -> 0, v_got, v_want;
    END IF;
  END LOOP;

  -- The header spellings: the umlaut spelled out, dropped, and an unrelated
  -- column that merely contains the words.
  IF app_private.fahrtenbuch_order_instant('{"Uhrzeit der Auftragsuebermittlung":"2026-08-01 09:00:01"}'::jsonb)
       IS DISTINCT FROM '2026-08-01T07:00:01+00:00'::timestamptz THEN
    RAISE EXCEPTION 'order time parity: the ue spelling of the header is not read';
  END IF;
  IF app_private.fahrtenbuch_order_instant('{"Standort des Fahrzeugs bei Auftragsuebermittlung":"2026-08-01 09:00:01"}'::jsonb) IS NOT NULL THEN
    RAISE EXCEPTION 'order time parity: the position column was read as the order time';
  END IF;
  IF app_private.fahrtenbuch_order_instant('{}'::jsonb) IS NOT NULL
     OR app_private.fahrtenbuch_order_instant(NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'order time parity: a row with no such column must answer NULL';
  END IF;
END
$parity$;

-- Only rows the twin can read are written, so the legal book's untouched rows
-- keep their updated_at. The old trigger does not know the column yet.
UPDATE public.fahrtenbuch_trips t
   SET order_transmitted_at = d.instant
  FROM (
    SELECT id, app_private.fahrtenbuch_order_instant(raw_data_json) AS instant
      FROM public.fahrtenbuch_trips
     WHERE order_transmitted_at IS NULL
  ) d
 WHERE t.id = d.id
   AND d.instant IS NOT NULL;

-- ─── 4. The column is written once at import ────────────────────────────────

-- Restated from 20261027170000 with `order_transmitted_at` added at the end of
-- the protected list; every other column is carried over in the same order.
CREATE OR REPLACE FUNCTION public.protect_fahrtenbuch_immutable_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF (
    OLD.trip_date            IS DISTINCT FROM NEW.trip_date            OR
    OLD.start_time           IS DISTINCT FROM NEW.start_time           OR
    OLD.end_time             IS DISTINCT FROM NEW.end_time             OR
    OLD.duration_minutes     IS DISTINCT FROM NEW.duration_minutes     OR
    OLD.car_id               IS DISTINCT FROM NEW.car_id               OR
    OLD.car_identifier       IS DISTINCT FROM NEW.car_identifier       OR
    OLD.route_start          IS DISTINCT FROM NEW.route_start          OR
    OLD.route_end            IS DISTINCT FROM NEW.route_end            OR
    OLD.description          IS DISTINCT FROM NEW.description          OR
    OLD.price_amount         IS DISTINCT FROM NEW.price_amount         OR
    OLD.cash_amount          IS DISTINCT FROM NEW.cash_amount          OR
    OLD.online_amount        IS DISTINCT FROM NEW.online_amount        OR
    OLD.tip_amount           IS DISTINCT FROM NEW.tip_amount           OR
    OLD.action_amount        IS DISTINCT FROM NEW.action_amount        OR
    OLD.raw_data_json        IS DISTINCT FROM NEW.raw_data_json        OR
    OLD.original_driver_id   IS DISTINCT FROM NEW.original_driver_id   OR
    OLD.original_driver_name IS DISTINCT FROM NEW.original_driver_name OR
    OLD.import_id            IS DISTINCT FROM NEW.import_id            OR
    OLD.company_id           IS DISTINCT FROM NEW.company_id           OR
    OLD.source_status        IS DISTINCT FROM NEW.source_status        OR
    OLD.is_canceled          IS DISTINCT FROM NEW.is_canceled          OR
    OLD.start_at             IS DISTINCT FROM NEW.start_at             OR
    OLD.end_at               IS DISTINCT FROM NEW.end_at               OR
    OLD.time_zone            IS DISTINCT FROM NEW.time_zone            OR
    OLD.time_source          IS DISTINCT FROM NEW.time_source          OR
    OLD.trip_status          IS DISTINCT FROM NEW.trip_status          OR
    OLD.needs_review         IS DISTINCT FROM NEW.needs_review         OR
    OLD.review_reasons       IS DISTINCT FROM NEW.review_reasons       OR
    OLD.currency             IS DISTINCT FROM NEW.currency             OR
    OLD.currency_source      IS DISTINCT FROM NEW.currency_source      OR
    OLD.source_row_key       IS DISTINCT FROM NEW.source_row_key       OR
    OLD.source_row_key_basis IS DISTINCT FROM NEW.source_row_key_basis OR
    OLD.declined_fee_cents   IS DISTINCT FROM NEW.declined_fee_cents   OR
    OLD.order_transmitted_at IS DISTINCT FROM NEW.order_transmitted_at
  ) THEN
    RAISE EXCEPTION
      'fahrtenbuch_trips: immutable fields cannot be modified after insert.';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ─── 5. Self-checks ─────────────────────────────────────────────────────────

DO $selfcheck$
DECLARE
  v_refused boolean := false;
  v_unread  bigint;
BEGIN
  -- 1. The column is a timestamptz and nullable (an older release inserts none).
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = 'public.fahrtenbuch_trips'::regclass AND a.attname = 'order_transmitted_at'
       AND NOT a.attisdropped AND NOT a.attnotnull
       AND format_type(a.atttypid, a.atttypmod) = 'timestamp with time zone'
  ) THEN
    RAISE EXCEPTION 'order time self-check 1: order_transmitted_at is missing, not a timestamptz, or NOT NULL';
  END IF;

  -- 2. The helper is an invoker with a fixed search_path, and no API role can execute it.
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'app_private.fahrtenbuch_order_instant(jsonb)'::regprocedure AND prosecdef)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'app_private.fahrtenbuch_order_instant(jsonb)'::regprocedure
                      AND proconfig @> ARRAY['search_path=pg_catalog, public'])
     OR has_function_privilege('anon', 'app_private.fahrtenbuch_order_instant(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.fahrtenbuch_order_instant(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'order time self-check 2: the helper is a definer, unpinned or executable by an API role';
  END IF;

  -- 3. The restated trigger refuses the new column, still refuses an old one,
  --    and still lets an assignment column move. Fired on a scratch copy.
  CREATE TEMP TABLE _fb_order_probe (LIKE public.fahrtenbuch_trips INCLUDING DEFAULTS) ON COMMIT DROP;
  CREATE TRIGGER _fb_order_probe BEFORE UPDATE ON _fb_order_probe
    FOR EACH ROW EXECUTE FUNCTION public.protect_fahrtenbuch_immutable_fields();
  INSERT INTO _fb_order_probe (company_id, import_id, trip_date, original_driver_name,
                               assigned_driver_name, order_transmitted_at)
  VALUES (gen_random_uuid(), gen_random_uuid(), DATE '2026-10-01', 'probe', 'probe', now());

  BEGIN
    UPDATE _fb_order_probe SET order_transmitted_at = now() + interval '1 minute';
  EXCEPTION WHEN raise_exception THEN
    v_refused := true;
  END;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'order time self-check 3: the trigger let order_transmitted_at change';
  END IF;

  v_refused := false;
  BEGIN
    UPDATE _fb_order_probe SET declined_fee_cents = 700;
  EXCEPTION WHEN raise_exception THEN
    v_refused := true;
  END;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'order time self-check 3: the restatement lost declined_fee_cents';
  END IF;

  UPDATE _fb_order_probe SET assignment_note = 'probe';
  DROP TABLE _fb_order_probe;

  -- 4. After the backfill, no stored row still names a readable order time
  --    while holding NULL.
  SELECT count(*) INTO v_unread
    FROM public.fahrtenbuch_trips
   WHERE order_transmitted_at IS NULL
     AND app_private.fahrtenbuch_order_instant(raw_data_json) IS NOT NULL;
  IF v_unread <> 0 THEN
    RAISE EXCEPTION 'order time self-check 4: % rows still lack an order time the helper reads', v_unread;
  END IF;
END
$selfcheck$;
