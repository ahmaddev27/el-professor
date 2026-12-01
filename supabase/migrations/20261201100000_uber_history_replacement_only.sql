-- ════════════════════════════════════════════════════════════════════════════
--  Uber history: a replacement, never a deletion (owner, 01.12.2026)
-- ════════════════════════════════════════════════════════════════════════════
--
--  The owner's rule: every Uber row the history rebuild removes must be on
--  Uber's side and pulled from it, so what happens is a replacement and not a
--  deletion, and it happens only when it is certain. Before this migration
--  four paths could remove more than they put back:
--
--    1. A multi-day row (the old weekly import) was converted to day rows when
--       every day of its span was staged, fresh and reported at least once.
--       Nothing compared its amount with the days that replaced it: a day Uber
--       did not report, or a type Uber did not send, simply vanished.
--    2. A single-day row on a day Uber reported the driver with no figure was
--       deleted and nothing was written in its place.
--    3. A changed single-day row was replaced when Uber's day held any row of
--       the key: a type the stored day held with a figure and Uber's day did
--       not hold was deleted with nothing in its place.
--    4. Nothing checked, after the writes, that the deletes and the inserts
--       matched.
--
--  What this migration changes, all inside app_private.uber_history_week:
--
--    1. The sum rule. For each key whose multi-day rows would be converted,
--       the stored rows and Uber's day rows that would replace them are summed
--       in cents, type by type, per span and over all of the key's spans. A
--       type on one side only is a mismatch. Only an exact match converts. A
--       key that does not match is held for the week like a hand-typed week:
--       its multi-day rows stay (reason `sum_differs`), and its day rows are
--       neither deleted nor written. The report carries both cent figures.
--    2. A day Uber reported with no figure is never cleared: its stored rows
--       stay and are counted (`driver_days_kept_reported_empty`). Such a day
--       also means the driver's week is not rebuilt, so no hand-typed copy of
--       it is removed.
--    3. A stored day is replaced only when Uber's staged day holds every type
--       the stored day holds with a figure (a sum that is not 0). A stored type
--       summing to 0 may go, because Uber omits a type with no figure.
--       Otherwise the day is kept exactly as in rule 2: nothing of that
--       driver-day is deleted or written, it is counted
--       (`driver_days_kept_type_missing`), and the driver's week is not
--       rebuilt. A weekly row over such a day is compared without that day,
--       so it is held by rule 1 instead of being converted around a kept day.
--    4. The guard. Each Uber delete is preceded by a read of what it removes,
--       by its own bounds and under a row lock. After the inserts the week
--       raises `replacement_mismatch` and rolls back unless every removed
--       multi-day row is matched to the cent by inserted rows of its key and
--       type over its span and over all of its key's spans, every removed
--       single-day row has at least one inserted row of its key and day,
--       every type such a day held with a figure has an inserted row of that
--       type, every key that lost a row gained one, and every count is its
--       list's.
--       The rule lives in app_private.uber_history_replacement_problem, a pure
--       function of the three lists, so the kit probes each term directly.
--       The selection above is built so that it never chooses what the guard
--       refuses: the guard is the second wall, not the rule.
--
--  Unchanged: a changed single-day row is still replaced by Uber's day (the
--  day is Uber's since 20261130100000), and the report now counts those
--  driver-days with their cents before and after and the largest single fall.
--  The three deletes are the same text as 20261130130000's, the hand-typed
--  copies' rule and archive are untouched, and so are the approval, the
--  grants and every other function. Nothing changes at deploy: no row moves
--  until a week is applied.
--
--  Out of scope, named: the morning sync (income_uber_day_sync) still clears a
--  reported driver-day with no figures; this migration does not touch it.

-- --- 1. The guard's rule, as a pure function --------------------------------------

-- NULL when the inserted rows replace the removed ones, else the first rule
-- that fails:
--   malformed         a field of a list is missing
--   span_sum          a removed multi-day span: per type, removed cents of that
--                     exact span against inserted cents of its key on its days
--   key_sum           the same over all of a key's removed spans together
--   day_not_replaced  a removed single-day row whose key and day got no row
--   type_not_replaced a type of a removed day whose removed rows do not sum to
--                     0 and whose key and day got no row of that type
-- A key that lost rows and gained none fails span_sum or day_not_replaced.
-- A type on one side only is a mismatch: its sum is NULL on the other side.
-- p_gone_multi: [{key, s, e, type, cents}], p_gone_day: [{key, day, type,
-- cents}], p_inserted: the week's insert list, [{key, day, type, amount}].
CREATE OR REPLACE FUNCTION app_private.uber_history_replacement_problem(
  p_gone_multi jsonb,
  p_gone_day   jsonb,
  p_inserted   jsonb
)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_problem text;
BEGIN
  IF jsonb_typeof(p_gone_multi) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_gone_day) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_inserted) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'three arrays are required' USING ERRCODE = '22023';
  END IF;

  WITH
  gm AS (
    SELECT g.key, g.s, g.e, g.type, g.cents
      FROM jsonb_to_recordset(p_gone_multi) AS g(key text, s date, e date, type text, cents bigint)
  ),
  gd AS (
    SELECT g.key, g.day, g.type, g.cents
      FROM jsonb_to_recordset(p_gone_day) AS g(key text, day date, type text, cents bigint)
  ),
  ins AS (
    SELECT x->>'key' AS key, (x->>'day')::date AS day, x->>'type' AS type,
           round((x->>'amount')::numeric(12,2) * 100)::bigint AS cents
      FROM jsonb_array_elements(p_inserted) x
  ),
  types AS (
    SELECT gm.type FROM gm UNION SELECT ins.type FROM ins
  )
  SELECT CASE
    -- A field the comparison cannot read would compare NULL with NULL and pass.
    WHEN EXISTS (SELECT 1 FROM gm WHERE gm.key IS NULL OR gm.s IS NULL OR gm.e IS NULL
                                     OR gm.type IS NULL OR gm.cents IS NULL)
      OR EXISTS (SELECT 1 FROM gd WHERE gd.key IS NULL OR gd.day IS NULL
                                     OR gd.type IS NULL OR gd.cents IS NULL)
      OR EXISTS (SELECT 1 FROM ins WHERE ins.key IS NULL OR ins.day IS NULL
                                      OR ins.type IS NULL OR ins.cents IS NULL)
      THEN 'malformed'
    WHEN EXISTS (
      SELECT 1
        FROM (SELECT DISTINCT gm.key, gm.s, gm.e FROM gm) u CROSS JOIN types t
       WHERE (SELECT sum(g.cents) FROM gm g
               WHERE g.key = u.key AND g.s = u.s AND g.e = u.e AND g.type = t.type)
             IS DISTINCT FROM
             (SELECT sum(n.cents) FROM ins n
               WHERE n.key = u.key AND n.day BETWEEN u.s AND u.e AND n.type = t.type))
      THEN 'span_sum'
    WHEN EXISTS (
      SELECT 1
        FROM (SELECT DISTINCT gm.key FROM gm) u CROSS JOIN types t
       WHERE (SELECT sum(g.cents) FROM gm g WHERE g.key = u.key AND g.type = t.type)
             IS DISTINCT FROM
             (SELECT sum(n.cents) FROM ins n
               WHERE n.key = u.key AND n.type = t.type
                 AND EXISTS (SELECT 1 FROM gm g WHERE g.key = n.key AND n.day BETWEEN g.s AND g.e)))
      THEN 'key_sum'
    WHEN EXISTS (
      SELECT 1 FROM gd g
       WHERE NOT EXISTS (SELECT 1 FROM ins n WHERE n.key = g.key AND n.day = g.day))
      THEN 'day_not_replaced'
    -- A type with a figure is replaced by its own type. A type summing to 0
    -- may go, because Uber omits a type with no figure.
    WHEN EXISTS (
      SELECT 1 FROM gd g
       GROUP BY g.key, g.day, g.type
      HAVING sum(g.cents) <> 0
         AND NOT EXISTS (SELECT 1 FROM ins n WHERE n.key = g.key AND n.day = g.day AND n.type = g.type))
      THEN 'type_not_replaced'
  END INTO v_problem;
  RETURN v_problem;
END $fn$;

-- --- 2. The week, restated ---------------------------------------------------------

-- 20261130130000's body, with the sum rule, the reported-empty rule, the
-- figures of the day rule and the guard added. The three deletes are the same
-- text as before; what is new reads before them and checks after them.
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
  v_repl        jsonb;
  v_gone_multi  jsonb := '[]'::jsonb;
  v_gone_day    jsonb := '[]'::jsonb;
  v_multi_gone  integer := 0;
  v_day_gone    integer := 0;
  v_mismatch    text;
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
  -- 20261201100000: a driver-day whose stored rows hold a type with a figure
  -- that Uber's staged day for the key does not hold. Replacing it would
  -- delete that figure with nothing in its place, so the day is kept. A
  -- stored type summing to 0 may go, because Uber omits a type with no
  -- figure; a sum that cannot be read is not 0, so it keeps the day.
  tmiss_all AS (
    SELECT DISTINCT s.key, s.day
      FROM sday s JOIN kl k ON k.key = s.key
     WHERE k.linked
       AND EXISTS (SELECT 1 FROM rep r WHERE r.key = s.key AND r.day = s.day)
       AND EXISTS (SELECT 1 FROM inc n WHERE n.key = s.key AND n.day = s.day)
     GROUP BY s.key, s.day, s.type
    HAVING sum(s.amount) IS DISTINCT FROM 0
       AND NOT EXISTS (SELECT 1 FROM inc n WHERE n.key = s.key AND n.day = s.day AND n.type = s.type)
  ),
  -- 20261201100000: a multi-day row is replaced only by Uber's days that sum
  -- to it. The days a multi-day row being kept covers stay as they are.
  kcov0 AS (
    SELECT DISTINCT m.key, w.day
      FROM mrsn m JOIN rdays w ON w.day BETWEEN m.s AND m.e
     WHERE m.reason IS NOT NULL
  ),
  -- The multi-day rows that pass the old rules: candidates for replacement.
  mcand AS (
    SELECT m.key, m.s, m.e, m.type, m.amount FROM mrsn m WHERE m.reason IS NULL
  ),
  -- The days that would replace them: inside a candidate's span, not covered
  -- by a kept row, reported for the key, holding at least one figure, and not
  -- a day kept because its stored rows would lose a type. Such a day replaces
  -- nothing, so a weekly row over it is held unless the other days alone sum
  -- to it; were the day counted here, the row would convert and the guard
  -- would refuse the week on every run.
  mday AS (
    SELECT DISTINCT c.key, w.day
      FROM mcand c JOIN rdays w ON w.day BETWEEN c.s AND c.e
     WHERE NOT EXISTS (SELECT 1 FROM kcov0 k WHERE k.key = c.key AND k.day = w.day)
       AND EXISTS (SELECT 1 FROM rep r WHERE r.key = c.key AND r.day = w.day)
       AND EXISTS (SELECT 1 FROM inc n WHERE n.key = c.key AND n.day = w.day)
       AND NOT EXISTS (SELECT 1 FROM tmiss_all t WHERE t.key = c.key AND t.day = w.day)
  ),
  -- Compared per span and per key: two spans whose errors cancel fail on the
  -- span, two overlapping spans that each match fail on the key.
  munit AS (
    SELECT DISTINCT c.key, c.s, c.e FROM mcand c
    UNION
    SELECT DISTINCT c.key, NULL::date, NULL::date FROM mcand c
  ),
  mside AS (
    SELECT u.key, u.s, u.e, 'stored'::text AS side, c.type, round(c.amount * 100)::bigint AS cents
      FROM munit u
      JOIN mcand c ON c.key = u.key AND (u.s IS NULL OR (c.s = u.s AND c.e = u.e))
    UNION ALL
    SELECT u.key, u.s, u.e, 'uber'::text, n.type, round(n.amount * 100)::bigint
      FROM munit u
      JOIN mday d ON d.key = u.key AND (u.s IS NULL OR d.day BETWEEN u.s AND u.e)
      JOIN inc n ON n.key = d.key AND n.day = d.day
  ),
  -- A type on one side only sums to NULL on the other: a mismatch.
  mtype AS (
    SELECT x.key, x.s, x.e, x.type,
           sum(x.cents) FILTER (WHERE x.side = 'stored') AS stored,
           sum(x.cents) FILTER (WHERE x.side = 'uber') AS uber
      FROM mside x
     GROUP BY x.key, x.s, x.e, x.type
  ),
  mok AS (
    SELECT c.key,
           NOT EXISTS (SELECT 1 FROM mtype t WHERE t.key = c.key AND t.stored IS DISTINCT FROM t.uber) AS ok
      FROM (SELECT DISTINCT m.key FROM mcand m) c
  ),
  -- A driver-day Uber reported with no figure while we store rows for it: the
  -- rows stay, so that driver's week is not rebuilt.
  rempty_all AS (
    SELECT DISTINCT k.key, r.day
      FROM kl k JOIN rep r ON r.key = k.key
     WHERE k.linked
       AND NOT EXISTS (SELECT 1 FROM inc n WHERE n.key = r.key AND n.day = r.day)
       AND EXISTS (SELECT 1 FROM sday s WHERE s.key = r.key AND s.day = r.day)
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
                            WHERE x.driver_id = c.driver_id)
           AND NOT EXISTS (SELECT 1 FROM dkeys x JOIN mok k ON k.key = x.key
                            WHERE x.driver_id = c.driver_id AND k.ok IS NOT TRUE)
           AND NOT EXISTS (SELECT 1 FROM dkeys x JOIN rempty_all r ON r.key = x.key
                            WHERE x.driver_id = c.driver_id)
           AND NOT EXISTS (SELECT 1 FROM dkeys x JOIN tmiss_all t ON t.key = x.key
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
  kd0 AS (
    SELECT k.key, k.name, k.linked,
           (k.linked AND EXISTS (
              SELECT 1 FROM public.income h
               WHERE h.company_id = p_company AND h.source IS NULL
                 AND lower(btrim(h.driver_name)) = lower(btrim(k.name))
                 AND h.date BETWEEN p_monday AND p_monday + 6)
            AND NOT EXISTS (SELECT 1 FROM removable r WHERE r.driver_id = k.driver_id)) AS held
      FROM kl k
  ),
  -- 20261201100000: a key whose multi-day rows would be replaced but whose
  -- days do not sum to them is held for the week, its day rows included, the
  -- way a hand-typed week is held. A key with no verdict does not match.
  kd AS (
    SELECT z.key, z.name, z.linked, z.held,
           (z.linked AND NOT z.held
            AND EXISTS (SELECT 1 FROM mcand c WHERE c.key = z.key)
            AND NOT EXISTS (SELECT 1 FROM mok o WHERE o.key = z.key AND o.ok IS TRUE)) AS sumd
      FROM kd0 z
  ),
  act AS (
    SELECT kd.key, kd.name FROM kd WHERE kd.linked AND NOT kd.held AND NOT kd.sumd
  ),
  fresh AS (
    SELECT f.key, f.day FROM fresh_all f WHERE EXISTS (SELECT 1 FROM act a WHERE a.key = f.key)
  ),
  mdec AS (
    SELECT m.id, m.key, m.s, m.e, m.type, m.amount,
           CASE
             WHEN NOT kd.linked THEN 'not_linked'
             WHEN kd.held THEN 'manual_rows'
             WHEN m.reason IS NOT NULL THEN m.reason
             WHEN kd.sumd THEN 'sum_differs'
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
  -- 20261201100000: a day Uber reported with no figure is never cleared, and
  -- neither is a day whose stored rows would lose a type with a figure.
  chg AS (
    SELECT p.key, p.day FROM pairs p
     WHERE p.reported
       AND EXISTS (SELECT 1 FROM inc n WHERE n.key = p.key AND n.day = p.day)
       AND NOT EXISTS (SELECT 1 FROM tmiss_all t WHERE t.key = p.key AND t.day = p.day)
       AND (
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
              'not_linked',       count(*) FILTER (WHERE m.kept = 'not_linked'),
              'sum_differs',      count(*) FILTER (WHERE m.kept = 'sum_differs'))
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
       FROM hcls c),
    -- 20261201100000: what the sum rule holds back and what the day rule
    -- changes. Counts and cents only: no name, no driver id, no key.
    (SELECT jsonb_build_object(
              'driver_weeks_sum_differs', (SELECT count(*) FROM kd WHERE kd.sumd),
              'cents_sum_differs_stored', (
                SELECT jsonb_build_object(
                         'umsatz',    coalesce(sum(t.stored) FILTER (WHERE t.type = 'umsatz'), 0),
                         'aktionen',  coalesce(sum(t.stored) FILTER (WHERE t.type = 'aktionen'), 0),
                         'trinkgeld', coalesce(sum(t.stored) FILTER (WHERE t.type = 'trinkgeld'), 0),
                         'bargeld',   coalesce(sum(t.stored) FILTER (WHERE t.type = 'bargeld'), 0))
                  FROM mtype t JOIN kd ON kd.key = t.key
                 WHERE kd.sumd AND t.s IS NULL),
              'cents_sum_differs_uber', (
                SELECT jsonb_build_object(
                         'umsatz',    coalesce(sum(t.uber) FILTER (WHERE t.type = 'umsatz'), 0),
                         'aktionen',  coalesce(sum(t.uber) FILTER (WHERE t.type = 'aktionen'), 0),
                         'trinkgeld', coalesce(sum(t.uber) FILTER (WHERE t.type = 'trinkgeld'), 0),
                         'bargeld',   coalesce(sum(t.uber) FILTER (WHERE t.type = 'bargeld'), 0))
                  FROM mtype t JOIN kd ON kd.key = t.key
                 WHERE kd.sumd AND t.s IS NULL),
              'driver_days_kept_reported_empty', (
                SELECT count(*) FROM pairs p
                 WHERE p.reported
                   AND NOT EXISTS (SELECT 1 FROM inc n WHERE n.key = p.key AND n.day = p.day)
                   AND EXISTS (SELECT 1 FROM sday s WHERE s.key = p.key AND s.day = p.day)),
              'driver_days_kept_type_missing', (
                SELECT count(*) FROM pairs p
                  JOIN tmiss_all t ON t.key = p.key AND t.day = p.day),
              'changed_days', (
                SELECT count(*) FROM chg c
                 WHERE EXISTS (SELECT 1 FROM sday s WHERE s.key = c.key AND s.day = c.day)),
              'cents_changed_before', app_private.uber_history_cents((
                SELECT coalesce(jsonb_agg(jsonb_build_object('type', s.type, 'amount', s.amount)), '[]'::jsonb)
                  FROM sday s JOIN chg c ON c.key = s.key AND c.day = s.day)),
              'cents_changed_after', app_private.uber_history_cents((
                SELECT coalesce(jsonb_agg(jsonb_build_object('type', n.type, 'amount', n.amount)), '[]'::jsonb)
                  FROM inc n JOIN chg c ON c.key = n.key AND c.day = n.day
                 WHERE EXISTS (SELECT 1 FROM sday s WHERE s.key = c.key AND s.day = c.day))),
              -- The largest fall of one type on one changed driver-day.
              'largest_drop_cents', (
                SELECT coalesce(max(greatest(coalesce(b.cents, 0) - coalesce(a.cents, 0), 0)), 0)
                  FROM (SELECT s.key, s.day, s.type, round(sum(s.amount) * 100)::bigint AS cents
                          FROM sday s JOIN chg c ON c.key = s.key AND c.day = s.day
                         GROUP BY s.key, s.day, s.type) b
                  FULL JOIN (
                        SELECT n.key, n.day, n.type, round(sum(n.amount) * 100)::bigint AS cents
                          FROM inc n JOIN chg c ON c.key = n.key AND c.day = n.day
                         WHERE EXISTS (SELECT 1 FROM sday s WHERE s.key = c.key AND s.day = c.day)
                         GROUP BY n.key, n.day, n.type) a
                    ON a.key = b.key AND a.day = b.day AND a.type = b.type)))
  INTO v_multi_ids, v_day_ids, v_ins, v_kept, v_kept_days, v_manual, v_unlinked, v_stale,
       v_incomplete, v_del_items, v_unlk_items, v_copies, v_hand, v_repl;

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

      -- 20261201100000: what each Uber delete removes is read first, under a
      -- row lock and by that delete's own bounds, so what replaces it can be
      -- compared with it below.
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'key', g.source_driver_key, 's', g.source_period_start, 'e', g.source_period_end,
               'type', g.type, 'cents', round(g.amount * 100)::bigint)), '[]'::jsonb)
        INTO v_gone_multi
        FROM (SELECT i.source_driver_key, i.source_period_start, i.source_period_end, i.type, i.amount
                FROM public.income i
               WHERE i.company_id = p_company AND i.source = c_source
                 AND i.source_period_start <> i.source_period_end
                 AND i.id = ANY (v_multi_ids)
                 FOR UPDATE) g;

      DELETE FROM public.income i
       WHERE i.company_id = p_company AND i.source = c_source
         AND i.source_period_start <> i.source_period_end
         AND i.id = ANY (v_multi_ids);
      GET DIAGNOSTICS v_multi_gone = ROW_COUNT;

      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'key', g.source_driver_key, 'day', g.source_period_start,
               'type', g.type, 'cents', round(g.amount * 100)::bigint)), '[]'::jsonb)
        INTO v_gone_day
        FROM (SELECT i.source_driver_key, i.source_period_start, i.type, i.amount
                FROM public.income i
               WHERE i.company_id = p_company AND i.source = c_source
                 AND i.source_period_start = i.source_period_end
                 AND i.id = ANY (v_day_ids)
                 FOR UPDATE) g;

      DELETE FROM public.income i
       WHERE i.company_id = p_company AND i.source = c_source
         AND i.source_period_start = i.source_period_end
         AND i.id = ANY (v_day_ids);
      GET DIAGNOSTICS v_day_gone = ROW_COUNT;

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

      -- 20261201100000: a replacement, never a deletion. Every Uber row the two
      -- deletes removed must be replaced by what was just written, and every
      -- count must be its list's; otherwise the whole week rolls back.
      IF v_multi_gone <> cardinality(v_multi_ids) OR v_multi_gone <> jsonb_array_length(v_gone_multi)
         OR v_day_gone <> cardinality(v_day_ids) OR v_day_gone <> jsonb_array_length(v_gone_day)
         OR v_inserted <> jsonb_array_length(v_ins) THEN
        v_mismatch := 'count';
      ELSE
        v_mismatch := app_private.uber_history_replacement_problem(v_gone_multi, v_gone_day, v_ins);
      END IF;
      IF v_mismatch IS NOT NULL THEN
        RAISE EXCEPTION 'a replacement did not match what it replaced (%)', v_mismatch
          USING HINT = 'replacement_mismatch';
      END IF;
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
    'hand_held', v_hand->'hand_held') || v_repl;
END $fn$;

-- --- 3. The report, restated -------------------------------------------------------

-- 20261130130000's body, character for character, with the largest drop kept
-- as a maximum and eight flat numbers added before 'preview'. Counts and cents
-- only.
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
  v_drop    bigint := 0;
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
      v_drop  := greatest(v_drop, coalesce((v_week->>'largest_drop_cents')::bigint, 0));
      v_monday := v_monday + 7;
    END LOOP;
    -- The largest drop is the largest of the weeks', not their sum.
    IF v_sum IS NOT NULL THEN v_sum := jsonb_set(v_sum, '{largest_drop_cents}', to_jsonb(v_drop)); END IF;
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
    -- 20261201100000: flat numbers for the edge's report.
    'multi_day_held_sum_differs', coalesce((v_sum #>> '{multi_day_kept,sum_differs}')::bigint, 0),
    'sum_differs_stored_cents', (SELECT coalesce(sum((e.value #>> '{}')::numeric), 0)::bigint
                                   FROM jsonb_each(coalesce(v_sum->'cents_sum_differs_stored', '{}'::jsonb)) e),
    'sum_differs_uber_cents', (SELECT coalesce(sum((e.value #>> '{}')::numeric), 0)::bigint
                                 FROM jsonb_each(coalesce(v_sum->'cents_sum_differs_uber', '{}'::jsonb)) e),
    'changed_driver_days', coalesce((v_sum->>'changed_days')::bigint, 0),
    'changed_cents_before', (SELECT coalesce(sum((e.value #>> '{}')::numeric), 0)::bigint
                               FROM jsonb_each(coalesce(v_sum->'cents_changed_before', '{}'::jsonb)) e),
    'changed_cents_after', (SELECT coalesce(sum((e.value #>> '{}')::numeric), 0)::bigint
                              FROM jsonb_each(coalesce(v_sum->'cents_changed_after', '{}'::jsonb)) e),
    'largest_drop_cents', v_drop,
    'driver_days_kept_reported_empty', coalesce((v_sum->>'driver_days_kept_reported_empty')::bigint, 0),
    'driver_days_kept_type_missing', coalesce((v_sum->>'driver_days_kept_type_missing')::bigint, 0),
    'preview', v_sum,
    'weeks', v_weeks);
END $fn$;

-- --- 4. Who may call what ---------------------------------------------------------

DO $grants$
DECLARE
  v_sig text;
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION public.uber_history_report(uuid) FROM PUBLIC, anon, authenticated, service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.uber_history_report(uuid) TO service_role';

  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_week(uuid, date, boolean)',
    'app_private.uber_history_replacement_problem(jsonb, jsonb, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
  END LOOP;
END
$grants$;

COMMENT ON FUNCTION app_private.uber_history_replacement_problem(jsonb, jsonb, jsonb) IS
  'NULL when the inserted Uber day rows replace the removed Uber rows to the cent, else the rule that fails. The week raises replacement_mismatch on anything but NULL. 20261201100000.';
COMMENT ON FUNCTION public.uber_history_report(uuid) IS
  'Counts and cents of what applying would do: the hand-typed copies, the multi-day rows held because Uber''s days do not sum to them, and the changed days. Writes nothing. service_role only. 20261201100000.';

-- --- 5. Self-check: a release that loses a wall does not ship ------------------

DO $check$
DECLARE
  v_sig   text;
  v_src   text;
  v_stmt  text;
  v_n     integer;
  v_pos   integer[];
  v_got   text;
  v_case  record;
  c_hand  CONSTANT text := 'DELETE FROM public.income i WHERE i.company_id = p_company AND i.source IS NULL AND i.id = ANY (v_copy_ids);';
  c_multi CONSTANT text := 'DELETE FROM public.income i WHERE i.company_id = p_company AND i.source = c_source AND i.source_period_start <> i.source_period_end AND i.id = ANY (v_multi_ids);';
  c_day   CONSTANT text := 'DELETE FROM public.income i WHERE i.company_id = p_company AND i.source = c_source AND i.source_period_start = i.source_period_end AND i.id = ANY (v_day_ids);';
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
    RAISE EXCEPTION 'replacement self-check 1: % must be a service-role-only definer with a pinned path', v_sig;
  END IF;

  -- 2. The week and the guard's rule: definer, pinned path, no API grant.
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_week(uuid, date, boolean)',
    'app_private.uber_history_replacement_problem(jsonb, jsonb, jsonb)'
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
      RAISE EXCEPTION 'replacement self-check 2: % must be a definer with a pinned path and no API grant', v_sig;
    END IF;
  END LOOP;

  -- 3. The week holds exactly three deletes, each the same text as
  --    20261130130000's: one of hand-typed copies and the two Uber deletes.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src FROM pg_proc p
   WHERE p.oid = 'app_private.uber_history_week(uuid, date, boolean)'::regprocedure;
  SELECT count(*) INTO v_n FROM regexp_matches(v_src, 'DELETE FROM', 'gi');
  IF v_n <> 3 THEN
    RAISE EXCEPTION 'replacement self-check 3: the week must hold exactly three deletes, found %', v_n;
  END IF;
  FOR v_stmt IN SELECT m[1] FROM regexp_matches(v_src, '(DELETE FROM public\.income[^;]*;)', 'g') m LOOP
    IF v_stmt NOT IN (c_hand, c_multi, c_day) THEN
      RAISE EXCEPTION 'replacement self-check 3b: a delete is not one of the three bounded deletes: %', v_stmt;
    END IF;
  END LOOP;
  IF strpos(v_src, c_hand) = 0 OR strpos(v_src, c_multi) = 0 OR strpos(v_src, c_day) = 0
     OR strpos(v_src, 'c_source CONSTANT text := ''uber''') = 0 THEN
    RAISE EXCEPTION 'replacement self-check 3c: a bounded delete or the constant source is gone';
  END IF;

  -- 4. The order of the write block: archive, hand-typed delete, its count,
  --    each Uber delete read before it is run, the inserts, then the guard,
  --    still inside the block that turns a duplicate into already_imported.
  v_pos := ARRAY[
    strpos(v_src, 'INSERT INTO app_private.uber_history_hand_archive'),
    strpos(v_src, c_hand),
    strpos(v_src, 'IF v_archived <> cardinality(v_copy_ids) OR v_hand_gone <> v_archived THEN'),
    strpos(v_src, 'INTO v_gone_multi'),
    strpos(v_src, c_multi),
    strpos(v_src, 'GET DIAGNOSTICS v_multi_gone = ROW_COUNT;'),
    strpos(v_src, 'INTO v_gone_day'),
    strpos(v_src, c_day),
    strpos(v_src, 'GET DIAGNOSTICS v_day_gone = ROW_COUNT;'),
    strpos(v_src, 'INSERT INTO public.income'),
    strpos(v_src, 'GET DIAGNOSTICS v_inserted = ROW_COUNT;'),
    strpos(v_src, 'v_mismatch := app_private.uber_history_replacement_problem(v_gone_multi, v_gone_day, v_ins);'),
    strpos(v_src, 'USING HINT = ''replacement_mismatch'';'),
    strpos(v_src, 'WHEN unique_violation THEN')];
  FOR v_n IN 1 .. array_length(v_pos, 1) LOOP
    IF v_pos[v_n] = 0 OR (v_n > 1 AND v_pos[v_n] <= v_pos[v_n - 1]) THEN
      RAISE EXCEPTION 'replacement self-check 4: the write block lost its order at step %', v_n;
    END IF;
  END LOOP;
  IF strpos(v_src, 'IF v_multi_gone <> cardinality(v_multi_ids) OR v_multi_gone <> jsonb_array_length(v_gone_multi) OR v_day_gone <> cardinality(v_day_ids) OR v_day_gone <> jsonb_array_length(v_gone_day) OR v_inserted <> jsonb_array_length(v_ins) THEN') = 0
     OR strpos(v_src, 'IF v_mismatch IS NOT NULL THEN RAISE EXCEPTION') = 0 THEN
    RAISE EXCEPTION 'replacement self-check 4b: the guard lost its count check or its raise';
  END IF;
  -- A copy is removed only under the owner's yes when the week is written.
  IF strpos(v_src, 'v_may_remove := v_plan.approved_at IS NOT NULL OR (NOT p_write AND v_plan.had_uber_rows);') = 0 THEN
    RAISE EXCEPTION 'replacement self-check 4c: removing a copy no longer waits for the approval';
  END IF;

  -- 5. The selection never chooses what the guard refuses, and fails closed.
  IF strpos(v_src, 'NOT EXISTS (SELECT 1 FROM mtype t WHERE t.key = c.key AND t.stored IS DISTINCT FROM t.uber) AS ok') = 0
     OR strpos(v_src, 'AND NOT EXISTS (SELECT 1 FROM mok o WHERE o.key = z.key AND o.ok IS TRUE)) AS sumd') = 0
     OR strpos(v_src, 'SELECT kd.key, kd.name FROM kd WHERE kd.linked AND NOT kd.held AND NOT kd.sumd') = 0
     OR strpos(v_src, 'WHEN kd.sumd THEN ''sum_differs''') = 0
     OR strpos(v_src, 'WHERE x.driver_id = c.driver_id AND k.ok IS NOT TRUE)') = 0
     OR strpos(v_src, 'AND NOT EXISTS (SELECT 1 FROM dkeys x JOIN rempty_all r ON r.key = x.key') = 0
     OR strpos(v_src, 'WHERE p.reported AND EXISTS (SELECT 1 FROM inc n WHERE n.key = p.key AND n.day = p.day) AND NOT EXISTS (SELECT 1 FROM tmiss_all t WHERE t.key = p.key AND t.day = p.day) AND (') = 0
     OR strpos(v_src, 'HAVING sum(s.amount) IS DISTINCT FROM 0 AND NOT EXISTS (SELECT 1 FROM inc n WHERE n.key = s.key AND n.day = s.day AND n.type = s.type)') = 0
     OR strpos(v_src, 'AND NOT EXISTS (SELECT 1 FROM tmiss_all t WHERE t.key = c.key AND t.day = w.day)') = 0
     OR strpos(v_src, 'AND NOT EXISTS (SELECT 1 FROM dkeys x JOIN tmiss_all t ON t.key = x.key') = 0 THEN
    RAISE EXCEPTION 'replacement self-check 5: the sum rule, the reported-empty rule, the type rule or a fail-closed form is gone';
  END IF;

  -- 6. No other uber_history function deletes income, none truncates, and
  --    nothing deletes from the hand-typed archive.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname LIKE 'uber\_history\_%' AND n.nspname IN ('public', 'app_private')
       AND p.oid <> 'app_private.uber_history_week(uuid, date, boolean)'::regprocedure
       AND (p.prosrc ~* 'delete\s+from\s+(public\.)?income\M' OR p.prosrc ~* '\mtruncate\M')
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'app_private')
       AND p.prosrc ~* 'delete\s+from\s+(app_private\.)?uber_history_hand_archive'
  ) THEN
    RAISE EXCEPTION 'replacement self-check 6: a function other than the week deletes income, or one deletes from the archive';
  END IF;

  -- 7. The report keeps its hand-typed line and its dry run and carries the
  --    new figures, the largest drop as a maximum.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src FROM pg_proc p
   WHERE p.oid = 'public.uber_history_report(uuid)'::regprocedure;
  IF strpos(v_src, '''hand_copies'', app_private.uber_history_hand_line(v_sum->''hand_copies'')') = 0
     OR strpos(v_src, 'v_week := app_private.uber_history_week(p_company, v_monday, false);') = 0
     OR strpos(v_src, 'v_drop := greatest(v_drop, coalesce((v_week->>''largest_drop_cents'')::bigint, 0));') = 0
     OR strpos(v_src, '''multi_day_held_sum_differs''') = 0
     OR strpos(v_src, '''sum_differs_stored_cents''') = 0
     OR strpos(v_src, '''sum_differs_uber_cents''') = 0
     OR strpos(v_src, '''changed_driver_days''') = 0
     OR strpos(v_src, '''changed_cents_before''') = 0
     OR strpos(v_src, '''changed_cents_after''') = 0
     OR strpos(v_src, '''largest_drop_cents'', v_drop') = 0
     OR strpos(v_src, '''driver_days_kept_reported_empty''') = 0
     OR strpos(v_src, '''driver_days_kept_type_missing''') = 0 THEN
    RAISE EXCEPTION 'replacement self-check 7: the report lost its hand-typed line, its dry run or a new figure';
  END IF;

  -- 8. The guard's rule answers each case it must, probed rather than read.
  FOR v_case IN
    SELECT * FROM (VALUES
      ('match',
       '[{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"umsatz","cents":3000}]',
       '[{"key":"k","day":"2026-11-30","type":"umsatz","cents":500}]',
       '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":10.00},{"key":"k","day":"2026-11-24","type":"umsatz","amount":20.00},{"key":"k","day":"2026-11-30","type":"umsatz","amount":4.00}]',
       NULL),
      ('a day missing',
       '[{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"umsatz","cents":3000}]', '[]',
       '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":10.00}]',
       'span_sum'),
      ('a type on the inserted side only',
       '[{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"umsatz","cents":3000}]', '[]',
       '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":30.00},{"key":"k","day":"2026-11-23","type":"trinkgeld","amount":1.00}]',
       'span_sum'),
      ('overlapping spans that each match',
       '[{"key":"k","s":"2026-11-23","e":"2026-11-25","type":"umsatz","cents":3000},{"key":"k","s":"2026-11-24","e":"2026-11-26","type":"umsatz","cents":3000}]', '[]',
       '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":10.00},{"key":"k","day":"2026-11-24","type":"umsatz","amount":10.00},{"key":"k","day":"2026-11-25","type":"umsatz","amount":10.00},{"key":"k","day":"2026-11-26","type":"umsatz","amount":10.00}]',
       'key_sum'),
      ('a single day with no row',
       '[]', '[{"key":"k","day":"2026-11-23","type":"umsatz","cents":500},{"key":"k","day":"2026-11-24","type":"umsatz","cents":500}]',
       '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":5.00}]',
       'day_not_replaced'),
      ('a type with a figure not replaced by its own type',
       '[]', '[{"key":"k","day":"2026-11-23","type":"umsatz","cents":500},{"key":"k","day":"2026-11-23","type":"trinkgeld","cents":200}]',
       '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":5.00}]',
       'type_not_replaced'),
      ('a type summing to 0 that goes',
       '[]', '[{"key":"k","day":"2026-11-23","type":"umsatz","cents":500},{"key":"k","day":"2026-11-23","type":"trinkgeld","cents":0}]',
       '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":6.00}]',
       NULL),
      ('a field missing',
       '[{"key":"k","s":"2026-11-23","type":"umsatz","cents":3000}]', '[]',
       '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":30.00}]',
       'malformed')
    ) AS c(label, gm, gd, ins, expected)
  LOOP
    v_got := app_private.uber_history_replacement_problem(v_case.gm::jsonb, v_case.gd::jsonb, v_case.ins::jsonb);
    IF v_got IS DISTINCT FROM v_case.expected THEN
      RAISE EXCEPTION 'replacement self-check 8: % answered %, not %', v_case.label, v_got, v_case.expected;
    END IF;
  END LOOP;

  RAISE NOTICE 'uber history replacement self-check: passed';
END
$check$;

-- ════════════════════════════════════════════════════════════════════════════
--  The company's own administrator approves the rebuild (owner, 01.12.2026)
-- ════════════════════════════════════════════════════════════════════════════
--
--  The server keeps measuring and staging by itself. When a company that held
--  Uber rows is waiting for a yes, its own administrator reads what applying
--  would do (counts and cents only) and approves every week of the company at
--  once. Root's app_private.uber_history_approve stays as an emergency lever and
--  is not touched. The yes only lets the existing apply run: no hold-back rule,
--  no guard and no week function changes here.
--
--  The yes names the state it was given. The report is fingerprinted (sha-256
--  over the company and the whole report text), the approval recomputes the
--  report under the company's income lock and refuses, with report_changed,
--  when the fingerprint no longer matches.

-- --- 6. Who approved --------------------------------------------------------------

ALTER TABLE app_private.uber_history_plans ADD COLUMN IF NOT EXISTS approved_by uuid NULL;

DO $con$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'app_private.uber_history_plans'::regclass
                    AND conname = 'uber_history_plans_approved_by_needs_approval') THEN
    ALTER TABLE app_private.uber_history_plans
      ADD CONSTRAINT uber_history_plans_approved_by_needs_approval
      CHECK (approved_by IS NULL OR approved_at IS NOT NULL);
  END IF;
END
$con$;

-- --- 7. Helpers (no API grant) ------------------------------------------------------

CREATE OR REPLACE FUNCTION app_private.uber_history_fingerprint(p_company uuid, p_report jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN encode(sha256(convert_to(p_company::text || ':' || p_report::text, 'UTF8')), 'hex');
END $fn$;

-- The sum of the numbers of a flat object, as whole cents.
CREATE OR REPLACE FUNCTION app_private.uber_history_sum_values(p_obj jsonb)
RETURNS bigint
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN coalesce((SELECT sum((e.value #>> '{}')::numeric)
                     FROM jsonb_each(CASE WHEN jsonb_typeof(p_obj) = 'object' THEN p_obj ELSE '{}'::jsonb END) e
                    WHERE jsonb_typeof(e.value) = 'number'), 0)::bigint;
END $fn$;

-- What the browser may see of a report that waits for approval. Counts and
-- cents only: no name, no key, no id.
CREATE OR REPLACE FUNCTION app_private.uber_history_company_view(p_report jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_pre  jsonb := coalesce(p_report->'preview', '{}'::jsonb);
  v_kept jsonb := coalesce(v_pre->'multi_day_kept', '{}'::jsonb);
BEGIN
  RETURN jsonb_build_object(
    'from', p_report->>'oldest_day',
    'to', p_report->>'stage_end',
    'days_total', coalesce((p_report->>'days_total')::bigint, 0),
    'days_incomplete', coalesce((p_report->>'days_incomplete')::bigint, 0),
    'replaced', jsonb_build_object(
      'weekly_rows', coalesce((v_pre->>'multi_day_converted')::bigint, 0),
      'rows_deleted', coalesce((v_pre->>'rows_deleted')::bigint, 0),
      'rows_inserted', coalesce((v_pre->>'rows_inserted')::bigint, 0),
      'cents_deleted', app_private.uber_history_sum_values(v_pre->'cents_deleted'),
      'cents_inserted', app_private.uber_history_sum_values(v_pre->'cents_inserted')),
    'held_weekly_rows', jsonb_build_object(
      'sum_differs', coalesce((v_kept->>'sum_differs')::bigint, 0),
      'span_not_staged', coalesce((v_kept->>'span_not_staged')::bigint, 0),
      'before_reachable', coalesce((v_kept->>'before_reachable')::bigint, 0),
      'not_reported', coalesce((v_kept->>'not_reported')::bigint, 0),
      'manual_rows', coalesce((v_kept->>'manual_rows')::bigint, 0),
      'not_linked', coalesce((v_kept->>'not_linked')::bigint, 0)),
    'sum_differs', jsonb_build_object(
      'stored_cents', coalesce((p_report->>'sum_differs_stored_cents')::bigint, 0),
      'uber_cents', coalesce((p_report->>'sum_differs_uber_cents')::bigint, 0)),
    'changed_days', jsonb_build_object(
      'count', coalesce((p_report->>'changed_driver_days')::bigint, 0),
      'cents_before', coalesce((p_report->>'changed_cents_before')::bigint, 0),
      'cents_after', coalesce((p_report->>'changed_cents_after')::bigint, 0),
      'largest_drop_cents', coalesce((p_report->>'largest_drop_cents')::bigint, 0)),
    'kept_reported_empty', coalesce((p_report->>'driver_days_kept_reported_empty')::bigint, 0),
    'kept_type_missing', coalesce((p_report->>'driver_days_kept_type_missing')::bigint, 0),
    'hand_copies', jsonb_build_object(
      'rows', coalesce((p_report->>'hand_copy_rows')::bigint, 0),
      'cents', coalesce((p_report->>'hand_copy_cents')::bigint, 0)),
    'hand_held', (
      SELECT jsonb_object_agg(k.cls, jsonb_build_object(
               'rows', coalesce((p_report #>> ARRAY['hand_held', k.cls, 'rows'])::bigint, 0),
               'cents', coalesce((p_report #>> ARRAY['hand_held', k.cls, 'cents'])::bigint, 0)))
        FROM unnest(ARRAY['week_not_whole', 'no_uber', 'not_linked', 'name_shared', 'typed_twice',
                          'differs', 'mixed_week', 'not_rebuilt', 'copy_needs_approval']) k(cls)),
    'weeks', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'monday', w->>'monday',
               'replaced_weekly_rows', coalesce((w->>'multi_day_converted')::bigint, 0),
               'held_weekly_rows', app_private.uber_history_sum_values(w->'multi_day_kept'),
               'changed_days', coalesce((w->>'changed_days')::bigint, 0),
               'days_incomplete', coalesce((w->>'days_incomplete')::bigint, 0),
               'hand_copy_rows', coalesce((w #>> '{hand_copies,rows}')::bigint, 0),
               'hand_held_rows', coalesce((SELECT sum((h.value->>'rows')::bigint)
                                             FROM jsonb_each(coalesce(w->'hand_held', '{}'::jsonb)) h), 0))
               ORDER BY w->>'monday'), '[]'::jsonb)
        FROM jsonb_array_elements(coalesce(p_report->'weeks', '[]'::jsonb)) w));
END $fn$;

-- --- 8. The two public functions ------------------------------------------------------

CREATE OR REPLACE FUNCTION public.uber_history_company_report()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_company uuid := public.get_active_company_id();
  v_caller  uuid := auth.uid();
  v_report  jsonb;
  v_waiting boolean;
BEGIN
  -- A company and no membership is a platform account inside a context; it
  -- must be refused before the administrator check, which is true in a support session.
  IF v_company IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.user_profiles up
        WHERE up.user_id = v_caller AND up.company_id IS NOT NULL) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'platform_session_not_allowed');
  END IF;
  IF v_company IS NULL OR NOT coalesce(public.is_company_admin(), false) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM app_private.uber_history_plans p WHERE p.company_id = v_company) THEN
    RETURN jsonb_build_object('ok', true, 'planned', false);
  END IF;

  v_report  := public.uber_history_report(v_company);
  v_waiting := (v_report->>'phase') = 'wait_approval';
  RETURN jsonb_build_object(
    'ok', true, 'planned', true,
    'phase', v_report->>'phase',
    'approved', coalesce((v_report->>'approved')::boolean, false),
    'fingerprint', CASE WHEN v_waiting THEN app_private.uber_history_fingerprint(v_company, v_report) END,
    'view', CASE WHEN v_waiting THEN app_private.uber_history_company_view(v_report) END);
END $fn$;

CREATE OR REPLACE FUNCTION public.uber_history_company_approve(p_report_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_note    CONSTANT text := 'Approved by the company administrator in the app';
  v_company uuid := public.get_active_company_id();
  v_caller  uuid := auth.uid();
  v_report  jsonb;
  v_found   uuid;
BEGIN
  IF v_company IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.user_profiles up
        WHERE up.user_id = v_caller AND up.company_id IS NOT NULL) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'platform_session_not_allowed');
  END IF;
  IF v_company IS NULL OR NOT coalesce(public.is_company_admin(), false) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  -- The apply and the morning writer take this key too, so no Uber row moves
  -- between the report recomputed below and the yes.
  PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || v_company::text, 0));

  SELECT p.company_id INTO v_found FROM app_private.uber_history_plans p
   WHERE p.company_id = v_company FOR UPDATE;
  IF v_found IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_waiting');
  END IF;

  v_report := public.uber_history_report(v_company);
  IF (v_report->>'phase') IS DISTINCT FROM 'wait_approval' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_waiting');
  END IF;
  IF p_report_fingerprint IS DISTINCT FROM app_private.uber_history_fingerprint(v_company, v_report) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'report_changed');
  END IF;

  UPDATE app_private.uber_history_plans
     SET approved_at = now(), approval_note = c_note, approved_by = v_caller
   WHERE company_id = v_company;

  PERFORM app_private.audit_write(
    'write', 'uber_history.company_approve', 'ok', v_company, 'uber_history_plan', v_company::text,
    NULL,
    jsonb_build_object('fingerprint', p_report_fingerprint,
                       'view', app_private.uber_history_company_view(v_report) - 'weeks'));
  RETURN jsonb_build_object('ok', true, 'reason', 'approved');
END $fn$;

-- --- 9. Who may call what -------------------------------------------------------------

DO $grants2$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_history_company_report()',
    'public.uber_history_company_approve(text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_sig);
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_fingerprint(uuid, jsonb)',
    'app_private.uber_history_sum_values(jsonb)',
    'app_private.uber_history_company_view(jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
  END LOOP;
END
$grants2$;

COMMENT ON FUNCTION public.uber_history_company_report() IS
  'The company administrator''s read of the Uber history rebuild: the phase, and while it waits for a yes the counts and cents of what applying would do, with the fingerprint the approval must echo. Refusals are return values. 20261201100000.';
COMMENT ON FUNCTION public.uber_history_company_approve(text) IS
  'The company administrator approves every week of the rebuild at once, only for the report whose fingerprint it names. One audit row. Refusals are return values. 20261201100000.';

-- --- 10. Self-check of the approval --------------------------------------------------------

DO $check2$
DECLARE
  v_sig  text;
  v_src  text;
  v_a    text;
  v_b    text;
  v_r1   jsonb := '{"x":1,"y":[2,3]}'::jsonb;
  v_c1   uuid  := 'c0000000-0000-4000-8000-0000000000f1';
  v_c2   uuid  := 'c0000000-0000-4000-8000-0000000000f2';
BEGIN
  -- 1. Both public functions: definer, pinned path, authenticated only.
  FOREACH v_sig IN ARRAY ARRAY['public.uber_history_company_report()', 'public.uber_history_company_approve(text)'] LOOP
    IF NOT coalesce((SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)), false)
       OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)
                        AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
       OR has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR NOT has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'approval self-check 1: % is not definer + pinned + authenticated only', v_sig;
    END IF;
  END LOOP;

  -- 2. The helpers are reachable by no API role.
  FOREACH v_sig IN ARRAY ARRAY['app_private.uber_history_fingerprint(uuid, jsonb)',
                               'app_private.uber_history_sum_values(jsonb)',
                               'app_private.uber_history_company_view(jsonb)'] LOOP
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'approval self-check 2: % is executable by an API role', v_sig;
    END IF;
  END LOOP;

  -- 3. The platform check comes before the administrator check, in both.
  FOREACH v_sig IN ARRAY ARRAY['public.uber_history_company_report()', 'public.uber_history_company_approve(text)'] LOOP
    v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig));
    IF strpos(v_src, 'platform_session_not_allowed') = 0 OR strpos(v_src, 'is_company_admin()') = 0
       OR strpos(v_src, 'platform_session_not_allowed') > strpos(v_src, 'is_company_admin()') THEN
      RAISE EXCEPTION 'approval self-check 3: % does not refuse a platform context before the admin check', v_sig;
    END IF;
  END LOOP;

  -- 4. The approval's walls.
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.uber_history_company_approve(text)'));
  IF strpos(v_src, '''report_changed''') = 0 OR strpos(v_src, '''not_waiting''') = 0
     OR strpos(v_src, '''not_authorized''') = 0
     OR strpos(v_src, 'pg_advisory_xact_lock(hashtextextended(''income_import_uber:''') = 0
     OR strpos(v_src, 'FOR UPDATE') = 0
     OR strpos(v_src, 'approved_by = v_caller') = 0
     OR strpos(v_src, 'IS DISTINCT FROM app_private.uber_history_fingerprint') = 0
     OR strpos(v_src, '''uber_history.company_approve''') = 0
     OR strpos(v_src, 'pg_advisory_xact_lock') > strpos(v_src, 'FOR UPDATE') THEN
    RAISE EXCEPTION 'approval self-check 4: the approval lost a wall';
  END IF;

  -- 5. The column and its CHECK.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'app_private.uber_history_plans'::regclass
                    AND attname = 'approved_by' AND NOT attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = 'app_private.uber_history_plans'::regclass
                       AND conname = 'uber_history_plans_approved_by_needs_approval'
                       AND pg_get_constraintdef(oid) LIKE '%approved_by IS NULL%approved_at IS NOT NULL%') THEN
    RAISE EXCEPTION 'approval self-check 5: approved_by or its CHECK is missing';
  END IF;

  -- 6. The fingerprint: 64 hex, stable, and tied to the company and the report.
  v_a := app_private.uber_history_fingerprint(v_c1, v_r1);
  v_b := app_private.uber_history_fingerprint(v_c1, v_r1);
  IF v_a !~ '^[0-9a-f]{64}$' OR v_a IS DISTINCT FROM v_b
     OR v_a = app_private.uber_history_fingerprint(v_c2, v_r1)
     OR v_a = app_private.uber_history_fingerprint(v_c1, '{"x":2,"y":[2,3]}'::jsonb) THEN
    RAISE EXCEPTION 'approval self-check 6: the fingerprint is not stable and specific';
  END IF;

  -- 7. The edge door cannot forge the approval's audit row.
  IF EXISTS (SELECT 1 FROM app_private.platform_edge_audit_actions() a
              WHERE a.action = 'uber_history.company_approve') THEN
    RAISE EXCEPTION 'approval self-check 7: uber_history.company_approve is on the edge audit allow-list';
  END IF;

  -- 8. The view answers counts only, every closed key present.
  v_r1 := app_private.uber_history_company_view('{}'::jsonb);
  IF NOT (v_r1 ?& ARRAY['from','to','days_total','days_incomplete','replaced','held_weekly_rows','sum_differs',
                        'changed_days','kept_reported_empty','kept_type_missing','hand_copies','hand_held','weeks'])
     OR jsonb_array_length(v_r1->'weeks') <> 0
     OR (SELECT count(*) FROM jsonb_object_keys(v_r1->'hand_held')) <> 9
     OR (SELECT count(*) FROM jsonb_object_keys(v_r1->'held_weekly_rows')) <> 6 THEN
    RAISE EXCEPTION 'approval self-check 8: the view lost a key';
  END IF;

  RAISE NOTICE 'uber history company approval self-check: passed';
END
$check2$;
