-- Uber history: a hand-typed copy of Uber's week is archived and removed
-- (owner, 30.11.2026 evening: "do what is right"; option 2, refined)
--
-- 20261130120000 rebuilds a company's Uber income by day and holds back every
-- driver-week that carries hand-typed income (source IS NULL), exactly as the
-- morning sync does. On production most of those hand rows are a weekly
-- figure typed on top of the Uber import. They are counted twice by the
-- Gehaelter screen, the Abrechnung screen and the Abrechnung SQL, none of
-- which filters on source. This migration removes exactly the hand rows that
-- are provably a copy of what Uber holds, and nothing else.
--
-- A hand-typed GROUP is (company, driver, business week, type): every hand row
-- whose name is that driver's (lower(btrim(...)), the hold-back's own match)
-- and whose date lies in the Monday-to-Sunday week. It is a COPY when its sum
-- equals, to the cent, Uber's figure for the same driver, week and type, where
-- Uber's figure is the staged day figures summed over the whole week. A
-- driver-week's hand rows are removed only when ALL of these hold:
--
--   1. the week lies wholly in the plan's measured range (oldest_day to
--      stage_end) and all seven days are staged complete: before the measured
--      first day nothing is deleted, the owner's rule as written;
--   2. the name is exactly one driver of the company, and that driver holds a
--      confirmed link and was reported on at least one day of the week;
--   3. EVERY hand group of that driver-week is a copy (a week with one group
--      that differs keeps all its rows, the copy included);
--   4. the week is rebuilt in full for that driver in the same transaction:
--      none of its multi-day Uber rows overlapping the week would be kept, and
--      none of its driver-days is newer than the staged data. So once the
--      transaction commits, every reported day holds Uber's staged figure and
--      the copy loses nothing Uber does not hold;
--   5. root recorded the owner's yes for the company
--      (app_private.uber_history_approve). A plan that applies without
--      approval (had_uber_rows = false) keeps its copies, held as before.
--
-- Everything else is held back exactly as 20261130120000 does it, and the
-- report says why: week_not_whole, no_uber, not_linked, name_shared,
-- typed_twice (two or more rows summing to exactly twice Uber's figure:
-- Dinari 10.08 and 17.08), differs, mixed_week, not_rebuilt and
-- copy_needs_approval.
--
-- A copy is ARCHIVED before it is deleted, in the same transaction: the full
-- row as jsonb in app_private.uber_history_hand_archive, with the plan's
-- creation, the approval and its note, the group's and Uber's cents, and the
-- time. app_private.uber_history_hand_restore(income_id) puts a row back.
-- Root only, like the approval.
--
-- Not changed: how any screen or the Abrechnung SQL sums income, any stored
-- or paid salary, the morning sync. Deploying this migration deletes nothing:
-- it restates two functions and adds one table and one function.
--
-- Comment style: this file uses line comments only. PostgreSQL block comments
-- nest, and a delimiter written inside one swallows the rest of the file.

-- --- 1. The archive --------------------------------------------------------------

-- One row per hand-typed income row removed as a copy. Root reads it as
-- supabase_admin; no API role reaches it. It sits in app_private, which the
-- driver delete guard (20261127130000) does not read: it holds a name inside
-- a json document and no driver id, as public.income itself does.
CREATE TABLE IF NOT EXISTS app_private.uber_history_hand_archive (
  archive_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  income_id        uuid NOT NULL,
  company_id       uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  monday           date NOT NULL,
  -- the whole public.income row as it stood, to_jsonb(row)
  income_row       jsonb NOT NULL,
  -- the hand group's sum and Uber's figure it was compared with, in cents
  group_cents      bigint NOT NULL,
  uber_cents       bigint NOT NULL,
  plan_created_at  timestamptz NOT NULL,
  plan_approved_at timestamptz NOT NULL,
  approval_note    text NOT NULL,
  archived_at      timestamptz NOT NULL DEFAULT now(),
  restored_at      timestamptz NULL,
  CONSTRAINT uber_history_hand_archive_monday CHECK (extract(isodow FROM monday) = 1),
  CONSTRAINT uber_history_hand_archive_copy CHECK (group_cents = uber_cents AND group_cents >= 0),
  -- A CHECK passes on NULL, so every term says what it means when a key is
  -- missing: a row that names no id, another company or no source is refused.
  CONSTRAINT uber_history_hand_archive_row CHECK (
    jsonb_typeof(income_row) = 'object'
    AND (income_row->>'id') IS NOT DISTINCT FROM income_id::text
    AND (income_row->>'company_id') IS NOT DISTINCT FROM company_id::text
    AND jsonb_typeof(income_row->'source') IS NOT DISTINCT FROM 'null'
    AND CASE WHEN (income_row->>'date') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
             THEN (income_row->>'date')::date BETWEEN monday AND monday + 6
             ELSE false END),
  CONSTRAINT uber_history_hand_archive_restored CHECK (restored_at IS NULL OR restored_at >= archived_at)
);

-- A row is archived live at most once; after a restore it may be archived again.
CREATE UNIQUE INDEX IF NOT EXISTS uber_history_hand_archive_live
  ON app_private.uber_history_hand_archive (income_id) WHERE restored_at IS NULL;
CREATE INDEX IF NOT EXISTS uber_history_hand_archive_company
  ON app_private.uber_history_hand_archive (company_id, monday);

REVOKE ALL ON TABLE app_private.uber_history_hand_archive FROM PUBLIC, anon, authenticated, service_role;

-- --- 2. The report's line for the copies ---------------------------------------

-- The summed hand_copies of the report's weeks, with zeros where there were
-- none and the euros beside the cents, so root reads one line per company.
CREATE OR REPLACE FUNCTION app_private.uber_history_hand_line(p_sum jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_line jsonb := app_private.uber_history_add(
    jsonb_build_object(
      'driver_weeks', 0, 'groups', 0, 'rows', 0, 'total_cents', 0,
      'cents', jsonb_build_object('umsatz', 0, 'aktionen', 0, 'trinkgeld', 0, 'bargeld', 0)),
    p_sum);
BEGIN
  RETURN v_line || jsonb_build_object('eur', round((v_line->>'total_cents')::numeric / 100, 2));
END $fn$;

-- --- 3. The one place the rule lives (restated) ---------------------------------

-- 20261130120000's body, with the hand-typed groups classified before the
-- hold-back is decided. For every driver-week with no hand row it computes
-- exactly what it computed before: `fresh` and `stale` are the old CTEs over
-- the keys that are not held, and a multi-day row's reason is the old CASE.
-- It holds exactly three deletes: the two Uber deletes, unchanged, and one of
-- hand-typed copies, bounded by the company, `source IS NULL` and the ids the
-- classification chose, and preceded by their archive.
CREATE OR REPLACE FUNCTION app_private.uber_history_week(
  p_company uuid,
  p_monday  date,
  p_write   boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_partner CONSTANT text := 'reidey';
  c_source  CONSTANT text := 'uber';
  v_plan        app_private.uber_history_plans%ROWTYPE;
  v_from        date;
  v_to          date;
  v_reach       date;
  v_whole       boolean;
  v_may_remove  boolean;
  v_multi_ids   uuid[];
  v_day_ids     uuid[];
  v_copies      jsonb;
  v_copy_ids    uuid[];
  v_hand        jsonb;
  v_ins         jsonb;
  v_kept        jsonb;
  v_kept_days   bigint;
  v_manual      bigint;
  v_unlinked    bigint;
  v_stale       bigint;
  v_incomplete  bigint;
  v_del_items   jsonb;
  v_unlk_items  jsonb;
  v_inserted    integer := 0;
  v_archived    integer := 0;
  v_hand_gone   integer := 0;
BEGIN
  IF p_company IS NULL OR p_monday IS NULL OR p_write IS NULL
     OR extract(isodow FROM p_monday) <> 1 THEN
    RAISE EXCEPTION 'a company, a Monday and a mode are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  IF NOT FOUND OR v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL THEN
    RAISE EXCEPTION 'the company has no measured plan' USING ERRCODE = '22023';
  END IF;

  v_from := greatest(p_monday, v_plan.oldest_day);
  v_to   := least(p_monday + 6, v_plan.stage_end);

  -- A day Reidey answered with drivers proves every later day is within reach.
  SELECT min(d.day) INTO v_reach
    FROM app_private.uber_history_days d
   WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0;

  -- A copy is judged only on a week that lies wholly in the measured range,
  -- every one of its seven days staged complete.
  v_whole := p_monday >= v_plan.oldest_day AND p_monday + 6 <= v_plan.stage_end
             AND (SELECT count(*) FROM app_private.uber_history_days d
                   WHERE d.company_id = p_company AND d.complete
                     AND d.day BETWEEN p_monday AND p_monday + 6) = 7;

  -- Removing a copy needs the owner's yes. The report runs before it is given,
  -- so for a plan that waits for it (had_uber_rows) it shows what the yes does.
  v_may_remove := v_plan.approved_at IS NOT NULL OR (NOT p_write AND v_plan.had_uber_rows);

  WITH
  rdays AS (
    SELECT d.day, d.complete, d.pulled_at, d.reported, d.rows
      FROM app_private.uber_history_days d
     WHERE d.company_id = p_company AND d.day BETWEEN v_from AND v_to
  ),
  rep AS (
    SELECT d.day, k #>> '{}' AS key
      FROM rdays d CROSS JOIN LATERAL jsonb_array_elements(d.reported) k
     WHERE d.complete
  ),
  inc AS (
    SELECT d.day, e->>'external_driver_id' AS key, e->>'type' AS type,
           (e->>'amount')::numeric(12,2) AS amount,
           CASE WHEN jsonb_typeof(e->'trip_count') = 'number' THEN (e->>'trip_count')::integer END AS trip_count,
           (e->>'week')::integer AS week, e->>'description' AS description
      FROM rdays d CROSS JOIN LATERAL jsonb_array_elements(d.rows) e
     WHERE d.complete
  ),
  sday AS (
    SELECT i.id, i.source_driver_key AS key, i.source_period_start AS day,
           i.type, i.amount, i.trip_count
      FROM public.income i
     WHERE i.company_id = p_company AND i.source = c_source
       AND i.source_period_start = i.source_period_end
       AND i.source_period_start BETWEEN v_from AND v_to
  ),
  smulti AS (
    SELECT i.id, i.source_driver_key AS key, i.source_period_start AS s,
           i.source_period_end AS e, i.type, i.amount
      FROM public.income i
     WHERE i.company_id = p_company AND i.source = c_source
       AND i.source_period_start <> i.source_period_end
       AND i.source_period_start <= p_monday + 6 AND i.source_period_end >= p_monday
  ),
  keys AS (
    SELECT r.key FROM rep r
    UNION SELECT s.key FROM sday s
    UNION SELECT m.key FROM smulti m
  ),
  -- Each key of the week and the driver its confirmed link names.
  kl AS (
    SELECT k.key, d.id AS driver_id, d.name, d.id IS NOT NULL AS linked
      FROM keys k
      LEFT JOIN public.partner_driver_links l
        ON l.company_id = p_company AND l.partner = c_partner
       AND l.external_driver_id = k.key AND l.status = 'linked'
      LEFT JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = p_company
  ),
  -- Every linked key's driver-days whose stored rows are not newer than the
  -- staged data. Restricted to the keys that are not held, this is the old
  -- `fresh`.
  fresh_all AS (
    SELECT k.key, d.day
      FROM kl k CROSS JOIN rdays d
     WHERE k.linked AND d.complete AND NOT EXISTS (
             SELECT 1 FROM public.income i
              WHERE i.company_id = p_company AND i.source = c_source
                AND i.source_driver_key = k.key
                AND i.source_period_start <= d.day AND i.source_period_end >= d.day
                AND i.created_at > d.pulled_at)
  ),
  -- Why a multi-day row would be kept, the two hold-backs aside: the old CASE's
  -- last four branches.
  mrsn AS (
    SELECT m.id, m.key, m.s, m.e, m.type, m.amount,
           CASE
             WHEN m.e - m.s > 6 THEN 'span_not_staged'
             WHEN EXISTS (SELECT 1 FROM generate_series(0, m.e - m.s) n
                           WHERE NOT EXISTS (SELECT 1 FROM fresh_all f WHERE f.key = m.key AND f.day = m.s + n))
               THEN 'span_not_staged'
             WHEN v_reach IS NULL OR m.s < v_reach THEN 'before_reachable'
             WHEN NOT EXISTS (SELECT 1 FROM rep r WHERE r.key = m.key AND r.day BETWEEN m.s AND m.e)
               THEN 'not_reported'
           END AS reason
      FROM smulti m
  ),
  -- Every linked key's driver-days that are skipped as fresher. Restricted to
  -- the keys that are not held, this is the old `stale`.
  stale_all AS (
    SELECT k.key, d.day
      FROM kl k CROSS JOIN rdays d
     WHERE k.linked AND d.complete
       AND NOT EXISTS (SELECT 1 FROM fresh_all f WHERE f.key = k.key AND f.day = d.day)
       AND (EXISTS (SELECT 1 FROM rep r WHERE r.key = k.key AND r.day = d.day)
            OR EXISTS (SELECT 1 FROM sday s WHERE s.key = k.key AND s.day = d.day))
  ),
  -- The hand-typed rows of the week, matched by name exactly as the hold-back
  -- matches them.
  hand AS (
    SELECT h.id, lower(btrim(h.driver_name)) AS nk, h.type, h.amount
      FROM public.income h
     WHERE h.company_id = p_company AND h.source IS NULL
       AND h.date BETWEEN p_monday AND p_monday + 6
  ),
  -- The company's drivers of those names; a name two drivers share is nobody's.
  dname AS (
    SELECT lower(btrim(d.name)) AS nk, count(*) AS n,
           CASE WHEN count(*) = 1 THEN (array_agg(d.id))[1] END AS driver_id
      FROM public.drivers d
     WHERE d.company_id = p_company
       AND lower(btrim(d.name)) IN (SELECT h.nk FROM hand h)
     GROUP BY lower(btrim(d.name))
  ),
  -- Every confirmed key of the company's drivers.
  dkeys AS (
    SELECT l.driver_id, l.external_driver_id AS key
      FROM public.partner_driver_links l
      JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = p_company
     WHERE l.company_id = p_company AND l.partner = c_partner AND l.status = 'linked'
  ),
  hg AS (
    SELECT h.nk, h.type, count(*) AS n, round(sum(h.amount) * 100)::bigint AS cents
      FROM hand h
     GROUP BY h.nk, h.type
  ),
  -- Each hand group against Uber's figure for the same driver, week and type.
  hgc AS (
    SELECT g.nk, g.type, g.n, g.cents, dn.driver_id, u.uber_rows, u.uber_cents,
           CASE
             WHEN NOT v_whole THEN 'week_not_whole'
             WHEN dn.n IS NULL THEN 'no_uber'
             WHEN dn.n > 1 THEN 'name_shared'
             WHEN NOT EXISTS (SELECT 1 FROM dkeys x WHERE x.driver_id = dn.driver_id) THEN 'not_linked'
             WHEN NOT EXISTS (SELECT 1 FROM rep r JOIN dkeys x ON x.key = r.key
                               WHERE x.driver_id = dn.driver_id) THEN 'no_uber'
             WHEN u.uber_rows = 0 THEN 'differs'
             WHEN g.n >= 2 AND u.uber_cents > 0 AND g.cents = 2 * u.uber_cents THEN 'typed_twice'
             WHEN g.cents <> u.uber_cents THEN 'differs'
             ELSE 'copy'
           END AS class
      FROM hg g
      LEFT JOIN dname dn ON dn.nk = g.nk
      CROSS JOIN LATERAL (
        SELECT count(n.key) AS uber_rows,
               coalesce(round(sum(n.amount) * 100), 0)::bigint AS uber_cents
          FROM inc n JOIN dkeys x ON x.key = n.key
         WHERE x.driver_id = dn.driver_id AND n.type = g.type) u
  ),
  -- Per driver: is every group a copy, and is the week rebuilt in full.
  hdw AS (
    SELECT c.driver_id,
           bool_and(c.class = 'copy') AS all_copy,
           NOT EXISTS (SELECT 1 FROM dkeys x JOIN mrsn m ON m.key = x.key
                        WHERE x.driver_id = c.driver_id AND m.reason IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM dkeys x JOIN stale_all s ON s.key = x.key
                            WHERE x.driver_id = c.driver_id) AS rebuilt
      FROM hgc c
     WHERE c.driver_id IS NOT NULL
     GROUP BY c.driver_id
  ),
  hcls AS (
    SELECT c.nk, c.type, c.n, c.cents, c.driver_id, c.uber_cents,
           CASE
             WHEN c.class <> 'copy' THEN c.class
             WHEN NOT w.all_copy THEN 'mixed_week'
             WHEN NOT w.rebuilt THEN 'not_rebuilt'
             WHEN NOT v_may_remove THEN 'copy_needs_approval'
             ELSE 'copy'
           END AS fin
      FROM hgc c LEFT JOIN hdw w ON w.driver_id = c.driver_id
  ),
  -- The drivers whose hand rows go: every group of theirs ended a copy.
  removable AS (
    SELECT c.driver_id FROM hcls c WHERE c.driver_id IS NOT NULL
     GROUP BY c.driver_id HAVING bool_and(c.fin = 'copy')
  ),
  kd AS (
    SELECT k.key, k.name, k.linked,
           (k.linked AND EXISTS (
              SELECT 1 FROM public.income h
               WHERE h.company_id = p_company AND h.source IS NULL
                 AND lower(btrim(h.driver_name)) = lower(btrim(k.name))
                 AND h.date BETWEEN p_monday AND p_monday + 6)
            AND NOT EXISTS (SELECT 1 FROM removable r WHERE r.driver_id = k.driver_id)) AS held
      FROM kl k
  ),
  act AS (
    SELECT kd.key, kd.name FROM kd WHERE kd.linked AND NOT kd.held
  ),
  fresh AS (
    SELECT f.key, f.day FROM fresh_all f WHERE EXISTS (SELECT 1 FROM act a WHERE a.key = f.key)
  ),
  mdec AS (
    SELECT m.id, m.key, m.s, m.e, m.type, m.amount,
           CASE
             WHEN NOT kd.linked THEN 'not_linked'
             WHEN kd.held THEN 'manual_rows'
             ELSE m.reason
           END AS kept
      FROM mrsn m JOIN kd ON kd.key = m.key
  ),
  kept_cov AS (
    SELECT DISTINCT m.key, w.day FROM mdec m JOIN rdays w ON w.day BETWEEN m.s AND m.e WHERE m.kept IS NOT NULL
  ),
  conv_cov AS (
    SELECT DISTINCT m.key, w.day FROM mdec m JOIN rdays w ON w.day BETWEEN m.s AND m.e WHERE m.kept IS NULL
  ),
  pairs AS (
    SELECT f.key, f.day,
           EXISTS (SELECT 1 FROM rep r WHERE r.key = f.key AND r.day = f.day) AS reported,
           EXISTS (SELECT 1 FROM conv_cov c WHERE c.key = f.key AND c.day = f.day) AS conv
      FROM fresh f
     WHERE NOT EXISTS (SELECT 1 FROM kept_cov c WHERE c.key = f.key AND c.day = f.day)
  ),
  chg AS (
    SELECT p.key, p.day FROM pairs p
     WHERE p.reported AND (
           p.conv
        OR EXISTS (SELECT s.type, s.amount, s.trip_count FROM sday s WHERE s.key = p.key AND s.day = p.day
                   EXCEPT
                   SELECT n.type, n.amount, n.trip_count FROM inc n WHERE n.key = p.key AND n.day = p.day)
        OR EXISTS (SELECT n.type, n.amount, n.trip_count FROM inc n WHERE n.key = p.key AND n.day = p.day
                   EXCEPT
                   SELECT s.type, s.amount, s.trip_count FROM sday s WHERE s.key = p.key AND s.day = p.day))
  ),
  stale AS (
    SELECT s.key, s.day FROM stale_all s WHERE EXISTS (SELECT 1 FROM act a WHERE a.key = s.key)
  )
  SELECT
    (SELECT coalesce(array_agg(m.id), ARRAY[]::uuid[]) FROM mdec m WHERE m.kept IS NULL),
    (SELECT coalesce(array_agg(s.id), ARRAY[]::uuid[])
       FROM sday s JOIN chg c ON c.key = s.key AND c.day = s.day),
    (SELECT coalesce(jsonb_agg(jsonb_build_object(
              'key', n.key, 'name', a.name, 'day', n.day, 'type', n.type, 'amount', n.amount,
              'trip_count', n.trip_count, 'week', n.week, 'description', n.description)), '[]'::jsonb)
       FROM inc n JOIN chg c ON c.key = n.key AND c.day = n.day JOIN act a ON a.key = n.key),
    (SELECT jsonb_build_object(
              'span_not_staged',  count(*) FILTER (WHERE m.kept = 'span_not_staged'),
              'before_reachable', count(*) FILTER (WHERE m.kept = 'before_reachable'),
              'not_reported',     count(*) FILTER (WHERE m.kept = 'not_reported'),
              'manual_rows',      count(*) FILTER (WHERE m.kept = 'manual_rows'),
              'not_linked',       count(*) FILTER (WHERE m.kept = 'not_linked'))
       FROM mdec m),
    (SELECT count(*) FROM sday s JOIN pairs p ON p.key = s.key AND p.day = s.day WHERE NOT p.reported),
    (SELECT count(*) FROM kd WHERE kd.linked AND kd.held),
    (SELECT count(*) FROM kd WHERE NOT kd.linked),
    (SELECT count(*) FROM stale),
    (SELECT count(*) FROM rdays d WHERE NOT d.complete),
    (SELECT coalesce(jsonb_agg(x.item), '[]'::jsonb) FROM (
        SELECT jsonb_build_object('type', m.type, 'amount', m.amount) AS item FROM mdec m WHERE m.kept IS NULL
        UNION ALL
        SELECT jsonb_build_object('type', s.type, 'amount', s.amount)
          FROM sday s JOIN chg c ON c.key = s.key AND c.day = s.day) x),
    (SELECT coalesce(jsonb_agg(jsonb_build_object('type', n.type, 'amount', n.amount)), '[]'::jsonb)
       FROM inc n JOIN kd ON kd.key = n.key WHERE NOT kd.linked),
    -- The copies that go: one entry per hand row, with its group's and Uber's cents.
    (SELECT coalesce(jsonb_agg(jsonb_build_object(
              'id', h.id, 'group_cents', c.cents, 'uber_cents', c.uber_cents)), '[]'::jsonb)
       FROM hand h
       JOIN hcls c ON c.nk = h.nk AND c.type = h.type
      WHERE c.fin = 'copy'),
    -- Counts and cents only: no name, no driver id, no key.
    (SELECT jsonb_build_object(
              'hand_copies', jsonb_build_object(
                'driver_weeks', (SELECT count(*) FROM removable),
                'groups', count(*) FILTER (WHERE c.fin = 'copy'),
                'rows', coalesce(sum(c.n) FILTER (WHERE c.fin = 'copy'), 0),
                'cents', jsonb_build_object(
                  'umsatz',    coalesce(sum(c.cents) FILTER (WHERE c.fin = 'copy' AND c.type = 'umsatz'), 0),
                  'aktionen',  coalesce(sum(c.cents) FILTER (WHERE c.fin = 'copy' AND c.type = 'aktionen'), 0),
                  'trinkgeld', coalesce(sum(c.cents) FILTER (WHERE c.fin = 'copy' AND c.type = 'trinkgeld'), 0),
                  'bargeld',   coalesce(sum(c.cents) FILTER (WHERE c.fin = 'copy' AND c.type = 'bargeld'), 0)),
                'total_cents', coalesce(sum(c.cents) FILTER (WHERE c.fin = 'copy'), 0)),
              'hand_held', (
                SELECT jsonb_object_agg(k.cls, jsonb_build_object(
                         'groups', (SELECT count(*) FROM hcls z WHERE z.fin = k.cls),
                         'rows', (SELECT coalesce(sum(z.n), 0) FROM hcls z WHERE z.fin = k.cls),
                         'cents', (SELECT coalesce(sum(z.cents), 0) FROM hcls z WHERE z.fin = k.cls)))
                  FROM unnest(ARRAY['week_not_whole', 'no_uber', 'not_linked', 'name_shared', 'typed_twice',
                                    'differs', 'mixed_week', 'not_rebuilt', 'copy_needs_approval']) k(cls)))
       FROM hcls c)
  INTO v_multi_ids, v_day_ids, v_ins, v_kept, v_kept_days, v_manual, v_unlinked, v_stale,
       v_incomplete, v_del_items, v_unlk_items, v_copies, v_hand;

  SELECT coalesce(array_agg((x->>'id')::uuid), ARRAY[]::uuid[]) INTO v_copy_ids
    FROM jsonb_array_elements(v_copies) x;

  IF p_write THEN
    BEGIN
      -- The copies are archived first, whole, and then removed; both statements
      -- must touch every chosen row or the week is not applied at all.
      INSERT INTO app_private.uber_history_hand_archive
             (income_id, company_id, monday, income_row, group_cents, uber_cents,
              plan_created_at, plan_approved_at, approval_note)
      SELECT i.id, i.company_id, p_monday, to_jsonb(i),
             (x->>'group_cents')::bigint, (x->>'uber_cents')::bigint,
             v_plan.created_at, v_plan.approved_at, v_plan.approval_note
        FROM jsonb_array_elements(v_copies) x
        JOIN public.income i ON i.id = (x->>'id')::uuid
       WHERE i.company_id = p_company AND i.source IS NULL;
      GET DIAGNOSTICS v_archived = ROW_COUNT;

      DELETE FROM public.income i
       WHERE i.company_id = p_company AND i.source IS NULL
         AND i.id = ANY (v_copy_ids);
      GET DIAGNOSTICS v_hand_gone = ROW_COUNT;

      IF v_archived <> cardinality(v_copy_ids) OR v_hand_gone <> v_archived THEN
        RAISE EXCEPTION 'a hand-typed copy was not archived and removed as one'
          USING HINT = 'hand_copy_mismatch';
      END IF;

      DELETE FROM public.income i
       WHERE i.company_id = p_company AND i.source = c_source
         AND i.source_period_start <> i.source_period_end
         AND i.id = ANY (v_multi_ids);

      DELETE FROM public.income i
       WHERE i.company_id = p_company AND i.source = c_source
         AND i.source_period_start = i.source_period_end
         AND i.id = ANY (v_day_ids);

      INSERT INTO public.income
             (description, amount, type, driver_name, date, week, trip_count, company_id,
              source, source_period_start, source_period_end, source_driver_key)
      SELECT x->>'description', (x->>'amount')::numeric(12,2), x->>'type',
             x->>'name',   -- OUR drivers row's name, as income_uber_day_sync writes it
             (x->>'day')::date, (x->>'week')::integer,
             CASE WHEN jsonb_typeof(x->'trip_count') = 'number' THEN (x->>'trip_count')::integer END,
             p_company, c_source, (x->>'day')::date, (x->>'day')::date, x->>'key'
        FROM jsonb_array_elements(v_ins) x;
      GET DIAGNOSTICS v_inserted = ROW_COUNT;
    EXCEPTION
      WHEN unique_violation THEN
        RAISE EXCEPTION 'a day of this week was already imported' USING ERRCODE = '23505', HINT = 'already_imported';
    END;
  ELSE
    v_inserted := jsonb_array_length(v_ins);
  END IF;

  RETURN jsonb_build_object(
    'monday', p_monday,
    'rows_deleted', cardinality(v_multi_ids) + cardinality(v_day_ids),
    'rows_inserted', v_inserted,
    'multi_day_converted', cardinality(v_multi_ids),
    'multi_day_kept', v_kept,
    'day_rows_kept_not_reported', v_kept_days,
    'driver_weeks_manual_held', v_manual,
    'driver_weeks_not_linked', v_unlinked,
    'driver_days_skipped_fresher', v_stale,
    'days_incomplete', v_incomplete,
    'cents_deleted', app_private.uber_history_cents(v_del_items),
    'cents_inserted', app_private.uber_history_cents(
      (SELECT coalesce(jsonb_agg(jsonb_build_object('type', x->>'type', 'amount', x->>'amount')), '[]'::jsonb)
         FROM jsonb_array_elements(v_ins) x)),
    'cents_not_linked', app_private.uber_history_cents(v_unlk_items),
    'hand_copies', v_hand->'hand_copies',
    'hand_held', v_hand->'hand_held');
END $fn$;

-- --- 4. Root's third lever --------------------------------------------------------

-- Puts one archived row back into public.income, exactly as it was, and marks
-- the archive row restored. Root only, as supabase_admin. Restoring brings the
-- double count back with it: the week then holds Uber's day rows and the copy.
CREATE OR REPLACE FUNCTION app_private.uber_history_hand_restore(p_income_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_row app_private.uber_history_hand_archive%ROWTYPE;
BEGIN
  IF p_income_id IS NULL THEN
    RAISE EXCEPTION 'an income id is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row FROM app_private.uber_history_hand_archive a
   WHERE a.income_id = p_income_id AND a.restored_at IS NULL;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_archived'); END IF;

  -- The key every income writer of the company takes, so a week being rebuilt
  -- never sees the row half way.
  PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || v_row.company_id::text, 0));

  SELECT * INTO v_row FROM app_private.uber_history_hand_archive a
   WHERE a.archive_id = v_row.archive_id AND a.restored_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_archived'); END IF;
  IF EXISTS (SELECT 1 FROM public.income i WHERE i.id = p_income_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'row_exists');
  END IF;

  INSERT INTO public.income
  SELECT (jsonb_populate_record(NULL::public.income, v_row.income_row)).*;

  UPDATE app_private.uber_history_hand_archive a
     SET restored_at = greatest(now(), a.archived_at)
   WHERE a.archive_id = v_row.archive_id;
  RETURN jsonb_build_object('ok', true);
END $fn$;

-- --- 5. The report, restated with the copies as a line of their own ------------

-- 20261130120000's body, character for character, with five keys added
-- before 'preview': the copies the yes would remove (rows, groups, driver
-- weeks, cents per type and in total, and the euros), what stays held and
-- why, and three flat numbers for the edge's report. Counts and cents only.
CREATE OR REPLACE FUNCTION public.uber_history_report(p_company uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan    app_private.uber_history_plans%ROWTYPE;
  v_total   integer;
  v_staged  integer;
  v_phase   text;
  v_lo      date;
  v_hi      date;
  v_monday  date;
  v_week    jsonb;
  v_weeks   jsonb := '[]'::jsonb;
  v_sum     jsonb := NULL;
BEGIN
  IF p_company IS NULL THEN
    RAISE EXCEPTION 'a company is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', true, 'planned', false); END IF;

  v_total  := CASE WHEN v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL THEN 0
                   ELSE v_plan.stage_end - v_plan.oldest_day + 1 END;
  v_staged := app_private.uber_history_staged_count(p_company);
  v_phase  := CASE
    WHEN v_plan.finished_at IS NOT NULL THEN 'done'
    WHEN v_plan.measured_at IS NULL THEN 'measure'
    WHEN v_staged < v_total THEN 'stage'
    WHEN v_plan.had_uber_rows AND v_plan.approved_at IS NULL THEN 'wait_approval'
    ELSE 'apply' END;

  IF v_plan.measured_at IS NOT NULL AND v_plan.finished_at IS NULL
     AND v_plan.oldest_day IS NOT NULL AND v_staged >= v_total THEN
    v_monday := coalesce(v_plan.applied_through + 7, v_plan.oldest_day);
    WHILE v_monday <= v_plan.stage_end LOOP
      v_week  := app_private.uber_history_week(p_company, v_monday, false);
      v_weeks := v_weeks || jsonb_build_array(v_week);
      v_sum   := app_private.uber_history_add(v_sum, v_week);
      v_monday := v_monday + 7;
    END LOOP;
  END IF;

  -- Rows are sorted by where their first day lies. With no measured range
  -- everything counts as before it: nothing of it will be touched.
  v_lo := coalesce(v_plan.oldest_day, 'infinity'::date);
  v_hi := coalesce(v_plan.stage_end, '-infinity'::date);

  RETURN jsonb_build_object(
    'ok', true, 'planned', true,
    'phase', v_phase,
    'had_uber_rows', v_plan.had_uber_rows,
    'approved', v_plan.approved_at IS NOT NULL,
    'approved_at', v_plan.approved_at,
    'measured_at', v_plan.measured_at,
    'oldest_day', v_plan.oldest_day,
    'stage_end', v_plan.stage_end,
    'reachable_from', (SELECT min(d.day) FROM app_private.uber_history_days d
                        WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0),
    'days_total', v_total,
    'days_staged', v_staged,
    'days_with_data', (SELECT count(*) FROM app_private.uber_history_days d
                        WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0),
    'days_incomplete', (SELECT count(*) FROM app_private.uber_history_days d
                         WHERE d.company_id = p_company AND NOT d.complete),
    'unmatched_total', (SELECT coalesce(sum(d.unmatched), 0) FROM app_private.uber_history_days d
                         WHERE d.company_id = p_company),
    'stored', (SELECT jsonb_build_object(
        'before_oldest', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start < v_lo),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start < v_lo)),
        'in_range', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start BETWEEN v_lo AND v_hi),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start BETWEEN v_lo AND v_hi)),
        'after_stage_end', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start > v_hi),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start > v_hi)))
        FROM public.income i WHERE i.company_id = p_company AND i.source = 'uber'),
    'hand_typed_in_range', (SELECT count(*) FROM public.income h
                             WHERE h.company_id = p_company AND h.source IS NULL
                               AND h.date BETWEEN v_lo AND v_hi),
    'hand_copies', app_private.uber_history_hand_line(v_sum->'hand_copies'),
    'hand_copy_rows', coalesce((v_sum #>> '{hand_copies,rows}')::bigint, 0),
    'hand_copy_cents', coalesce((v_sum #>> '{hand_copies,total_cents}')::bigint, 0),
    'hand_held', coalesce(v_sum->'hand_held', '{}'::jsonb),
    'hand_held_rows', (SELECT coalesce(sum((e.value->>'rows')::bigint), 0)
                         FROM jsonb_each(coalesce(v_sum->'hand_held', '{}'::jsonb)) e),
    'preview', v_sum,
    'weeks', v_weeks);
END $fn$;

-- --- 6. Who may call what ---------------------------------------------------------

DO $grants$
DECLARE
  v_sig text;
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION public.uber_history_report(uuid) FROM PUBLIC, anon, authenticated, service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.uber_history_report(uuid) TO service_role';

  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_week(uuid, date, boolean)',
    'app_private.uber_history_hand_restore(uuid)',
    'app_private.uber_history_hand_line(jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
  END LOOP;
END
$grants$;

COMMENT ON TABLE app_private.uber_history_hand_archive IS
  'Hand-typed income rows removed as a copy of Uber''s week, whole, with the approval they were removed under. Root reads it; app_private.uber_history_hand_restore puts a row back. 20261130130000.';
COMMENT ON FUNCTION app_private.uber_history_hand_restore(uuid) IS
  'Puts one archived hand-typed row back into public.income, exactly as it was. Root only. 20261130130000.';
COMMENT ON FUNCTION public.uber_history_report(uuid) IS
  'Counts and cents of what applying would do, the hand-typed copies on a line of their own. Writes nothing. service_role only. 20261130130000.';

-- --- 7. Self-check: a release that loses a wall does not ship ------------------

DO $check$
DECLARE
  v_sig   text;
  v_src   text;
  v_stmt  text;
  v_n     integer;
  v_probe text;
  v_hand  integer := 0;
  v_uber  integer := 0;
BEGIN
  -- 1. The report: definer, pinned path, service role only.
  v_sig := 'public.uber_history_report(uuid)';
  IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig))
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)
                      AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
     OR has_function_privilege('anon', v_sig, 'EXECUTE')
     OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                 WHERE p.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN
    RAISE EXCEPTION 'hand copies self-check 1: % must be a service-role-only definer with a pinned path', v_sig;
  END IF;

  -- 2. The app_private functions: definer, pinned path, no EXECUTE for any API role.
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_week(uuid, date, boolean)',
    'app_private.uber_history_hand_restore(uuid)',
    'app_private.uber_history_hand_line(jsonb)'
  ] LOOP
    IF to_regprocedure(v_sig) IS NULL
       OR NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig))
       OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)
                        AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
       OR has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN
      RAISE EXCEPTION 'hand copies self-check 2: % must be a definer with a pinned path and no API grant', v_sig;
    END IF;
  END LOOP;

  -- 3. The archive is reachable by no API role.
  IF has_table_privilege('anon', 'app_private.uber_history_hand_archive', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'app_private.uber_history_hand_archive', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('service_role', 'app_private.uber_history_hand_archive', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'hand copies self-check 3: the archive is reachable by an API role';
  END IF;

  -- 4. The week holds exactly three deletes, all of public.income and all
  --    bounded by the company: two by the constant source with no IS NULL, OR
  --    or COALESCE inside (20261130120000's two), and one by source IS NULL and
  --    the chosen ids, with no OR, no COALESCE and no other term.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src FROM pg_proc p
   WHERE p.oid = 'app_private.uber_history_week(uuid, date, boolean)'::regprocedure;
  SELECT count(*) INTO v_n FROM regexp_matches(v_src, 'DELETE FROM', 'g');
  IF v_n <> 3 THEN
    RAISE EXCEPTION 'hand copies self-check 4: the week must hold exactly three deletes, found %', v_n;
  END IF;
  IF strpos(v_src, 'c_source CONSTANT text := ''uber''') = 0 THEN
    RAISE EXCEPTION 'hand copies self-check 4b: the source is no longer a constant';
  END IF;
  FOR v_stmt IN SELECT m[1] FROM regexp_matches(v_src, '(DELETE FROM public\.income[^;]*;)', 'g') m LOOP
    IF v_stmt = 'DELETE FROM public.income i WHERE i.company_id = p_company AND i.source IS NULL AND i.id = ANY (v_copy_ids);' THEN
      v_hand := v_hand + 1;
    ELSIF strpos(v_stmt, 'i.company_id = p_company') > 0 AND strpos(v_stmt, 'i.source = c_source') > 0
          AND v_stmt !~* '(\sOR\s|COALESCE|IS NULL|IS DISTINCT)' THEN
      v_uber := v_uber + 1;
    ELSE
      RAISE EXCEPTION 'hand copies self-check 4c: a delete is not bounded as it must be: %', v_stmt;
    END IF;
  END LOOP;
  IF v_hand <> 1 OR v_uber <> 2 THEN
    RAISE EXCEPTION 'hand copies self-check 4d: expected one hand-typed and two Uber deletes, found % and %', v_hand, v_uber;
  END IF;
  -- The archive is written before the hand-typed delete, from the same list,
  -- and the count of both is compared before anything else moves.
  IF strpos(v_src, 'INSERT INTO app_private.uber_history_hand_archive') = 0
     OR strpos(v_src, 'INSERT INTO app_private.uber_history_hand_archive')
          > strpos(v_src, 'DELETE FROM public.income i WHERE i.company_id = p_company AND i.source IS NULL')
     OR strpos(v_src, 'IF v_archived <> cardinality(v_copy_ids) OR v_hand_gone <> v_archived THEN')
          < strpos(v_src, 'DELETE FROM public.income i WHERE i.company_id = p_company AND i.source IS NULL')
     OR strpos(v_src, 'IF v_archived <> cardinality(v_copy_ids) OR v_hand_gone <> v_archived THEN')
          > strpos(v_src, 'DELETE FROM public.income i WHERE i.company_id = p_company AND i.source = c_source AND i.source_period_start <> i.source_period_end') THEN
    RAISE EXCEPTION 'hand copies self-check 4e: the archive must precede the hand-typed delete and be counted before the Uber deletes';
  END IF;
  -- A copy is removed only under the owner's yes when the week is written.
  IF strpos(v_src, 'v_may_remove := v_plan.approved_at IS NOT NULL OR (NOT p_write AND v_plan.had_uber_rows);') = 0 THEN
    RAISE EXCEPTION 'hand copies self-check 4f: removing a copy no longer waits for the approval';
  END IF;

  -- 5. No other uber_history function deletes income, and none truncates anything.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname LIKE 'uber\_history\_%' AND n.nspname IN ('public', 'app_private')
       AND p.oid <> 'app_private.uber_history_week(uuid, date, boolean)'::regprocedure
       AND (p.prosrc ~* 'delete\s+from\s+(public\.)?income\M' OR p.prosrc ~* '\mtruncate\M')
  ) THEN
    RAISE EXCEPTION 'hand copies self-check 5: a function other than the week deletes income';
  END IF;
  -- Nothing deletes from the archive: a restore marks it, never removes it.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'app_private')
       AND p.prosrc ~* 'delete\s+from\s+(app_private\.)?uber_history_hand_archive'
  ) THEN
    RAISE EXCEPTION 'hand copies self-check 5b: a function deletes from the archive';
  END IF;

  -- 6. The report carries the copies on a line of their own.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src FROM pg_proc p
   WHERE p.oid = 'public.uber_history_report(uuid)'::regprocedure;
  IF strpos(v_src, '''hand_copies'', app_private.uber_history_hand_line(v_sum->''hand_copies'')') = 0
     OR strpos(v_src, '''hand_held'', coalesce(v_sum->''hand_held'', ''{}''::jsonb)') = 0
     OR strpos(v_src, 'v_week := app_private.uber_history_week(p_company, v_monday, false);') = 0 THEN
    RAISE EXCEPTION 'hand copies self-check 6: the report lost its hand-typed line or its dry run';
  END IF;

  -- 7. The archive's CHECKs refuse what they must, probed on a copy so no
  --    company row is needed. A CHECK passes on NULL, which is why each is
  --    probed and not read.
  CREATE TEMP TABLE _hc_probe (LIKE app_private.uber_history_hand_archive INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  BEGIN
    INSERT INTO _hc_probe (income_id, company_id, monday, income_row, group_cents, uber_cents,
                           plan_created_at, plan_approved_at, approval_note)
    VALUES ('2e000000-0000-4000-8000-0000000000f1', 'c0000000-0000-4000-8000-0000000000f1',
            date '2026-11-23',
            '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f1", "source": null, "date": "2026-11-29"}',
            100, 100, now(), now(), 'ok');
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'hand copies self-check 7: a well-formed archive row is refused';
  END;
  FOREACH v_probe IN ARRAY ARRAY[
    -- not a Monday
    $p$('2026-11-24', '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f1", "source": null, "date": "2026-11-24"}', 100, 100)$p$,
    -- the group did not equal Uber
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f1", "source": null, "date": "2026-11-24"}', 100, 99)$p$,
    -- no id, another id, no company, another company
    $p$('2026-11-23', '{"company_id": "c0000000-0000-4000-8000-0000000000f1", "source": null, "date": "2026-11-24"}', 100, 100)$p$,
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f2", "company_id": "c0000000-0000-4000-8000-0000000000f1", "source": null, "date": "2026-11-24"}', 100, 100)$p$,
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f1", "source": null, "date": "2026-11-24"}', 100, 100)$p$,
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f2", "source": null, "date": "2026-11-24"}', 100, 100)$p$,
    -- a source, and no source key at all
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f1", "source": "uber", "date": "2026-11-24"}', 100, 100)$p$,
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f1", "date": "2026-11-24"}', 100, 100)$p$,
    -- a date outside the week, no date, a malformed date
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f1", "source": null, "date": "2026-11-30"}', 100, 100)$p$,
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f1", "source": null}', 100, 100)$p$,
    $p$('2026-11-23', '{"id": "2e000000-0000-4000-8000-0000000000f1", "company_id": "c0000000-0000-4000-8000-0000000000f1", "source": null, "date": "24.11.2026"}', 100, 100)$p$,
    -- not an object
    $p$('2026-11-23', '[]', 100, 100)$p$
  ] LOOP
    BEGIN
      EXECUTE 'INSERT INTO _hc_probe (income_id, company_id, monday, income_row, group_cents, uber_cents, plan_created_at, plan_approved_at, approval_note) '
           || 'SELECT ''2e000000-0000-4000-8000-0000000000f1'', ''c0000000-0000-4000-8000-0000000000f1'', v.m::date, v.r::jsonb, v.g, v.u, now(), now(), ''ok'' '
           || 'FROM (VALUES ' || v_probe || ') v(m, r, g, u)';
      RAISE EXCEPTION 'hand copies self-check 7b: an archive row was stored that must be refused: %', v_probe;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  DROP TABLE _hc_probe;

  RAISE NOTICE 'uber history hand copies self-check: passed';
END
$check$;
