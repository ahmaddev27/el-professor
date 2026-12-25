/*
  Umsatzrechnungen: what a single session cannot show (migration 20261224130000).

  Named to sort AFTER income-invoices.sql: the runner stops at the first file
  that fails and the main file's verdict should be on the screen first. Two
  real sessions through dblink, each in its own transaction, so the fixtures
  are COMMITTED (company A, four weeks of 2024) and the end of the file
  removes them again.

    S1  two periods issued at once       -> the second waits, numbers follow on
    S2  one request sent twice at once   -> the second waits, then is a replay
    S3  one period issued twice at once  -> the second waits, then is refused
    S4  the first issue is rolled back   -> the second takes its number: no gap
*/

\set ON_ERROR_STOP on

-- ─── dblink ─────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'dblink') THEN
    CREATE SCHEMA IF NOT EXISTS _ii2_dblink;
    CREATE EXTENSION dblink WITH SCHEMA _ii2_dblink;
  END IF;
  PERFORM set_config('search_path',
    current_setting('search_path') || ', ' ||
    (SELECT quote_ident(n.nspname) FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'dblink'),
    false);
END $$;

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE TEMP TABLE _ii2_results (
  n        serial PRIMARY KEY,
  label    text   NOT NULL,
  expected text,
  actual   text,
  ok       boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _ii2_expect(p_label text, p_expected text, p_actual text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_ok boolean := p_actual IS NOT DISTINCT FROM p_expected;
BEGIN
  INSERT INTO _ii2_results (label, expected, actual, ok) VALUES (p_label, p_expected, p_actual, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok   % [%]', p_label, p_actual;
  ELSE
    RAISE NOTICE 'DIFF % -- expected [%] got [%]', p_label, p_expected, p_actual;
  END IF;
END $$;

/* How a second session reaches this server. Where the server has a Unix socket
   (the supabase/postgres image) that is the database and the user and nothing
   else, exactly as salary-cash.sql connects; a server with no socket (a Windows
   build, which is what a local replica of this kit runs on) is reached over TCP
   on the address and port this session came in on. */
CREATE OR REPLACE FUNCTION _ii2_conninfo() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT format('dbname=%s user=supabase_admin', current_database())
         || CASE WHEN coalesce(current_setting('unix_socket_directories', true), '') = ''
                 THEN format(' host=%s port=%s', coalesce(host(inet_server_addr()), 'localhost'), current_setting('port'))
                 ELSE '' END
$$;

/* A session that is company A's administrator, inside its own transaction, in the
   role PostgREST would run it as. */
CREATE OR REPLACE FUNCTION _ii2_open(p_name text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v_pid integer;
BEGIN
  PERFORM dblink_connect(p_name, _ii2_conninfo());
  PERFORM dblink_exec(p_name, 'BEGIN');
  PERFORM * FROM dblink(p_name, format('SELECT set_config(%L, %L, true)', 'request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000001')) AS t(v text);
  PERFORM * FROM dblink(p_name, format('SELECT set_config(%L, %L, true)', 'request.jwt.claim.role', 'authenticated')) AS t(v text);
  PERFORM * FROM dblink(p_name, format('SELECT set_config(%L, %L, true)', 'request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]')) AS t(v text);
  PERFORM dblink_exec(p_name, 'SET LOCAL ROLE authenticated');
  SELECT t.pid INTO v_pid FROM dblink(p_name, 'SELECT pg_backend_pid()') AS t(pid integer);
  RETURN v_pid;
END $$;

/* True when that backend is waiting on a lock, within p_seconds. */
CREATE OR REPLACE FUNCTION _ii2_waits(p_pid integer, p_seconds integer DEFAULT 10) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  v_tries integer := 0;
BEGIN
  WHILE v_tries < p_seconds * 20 LOOP
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.pid = p_pid AND a.wait_event_type = 'Lock') THEN
      RETURN true;
    END IF;
    PERFORM pg_sleep(0.05);
    v_tries := v_tries + 1;
  END LOOP;
  RETURN false;
END $$;

/* Waits for an asynchronous statement to finish and returns its error message,
   or its one text value, or '<still running>'. */
CREATE OR REPLACE FUNCTION _ii2_result(p_name text, p_seconds integer DEFAULT 20) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_tries integer := 0;
  v_value text;
  v_err   text;
BEGIN
  WHILE dblink_is_busy(p_name) = 1 AND v_tries < p_seconds * 20 LOOP
    PERFORM pg_sleep(0.05);
    v_tries := v_tries + 1;
  END LOOP;
  IF dblink_is_busy(p_name) = 1 THEN
    RETURN '<still running>';
  END IF;
  SELECT t.v INTO v_value FROM dblink_get_result(p_name, false) AS t(v text);
  v_err := dblink_error_message(p_name);
  PERFORM * FROM dblink_get_result(p_name, false) AS t(v text);
  RETURN CASE WHEN v_err IS NOT NULL AND v_err <> 'OK' THEN 'ERROR ' || v_err ELSE coalesce(v_value, '<no value>') END;
END $$;

/* One issue of the week starting on p_monday, figures confirmed as they are now,
   answering the numbers, 'replay [..]' or the refusal's reason. */
CREATE OR REPLACE FUNCTION _ii2_issue_sql(p_req integer, p_monday date) RETURNS text
LANGUAGE sql IMMUTABLE AS $body$
  SELECT format($f$
    SELECT CASE WHEN (r ->> 'ok')::boolean
                THEN CASE WHEN r ->> 'replay' = 'true' THEN 'replay ' ELSE '' END || (r -> 'numbers')::text
                ELSE r ->> 'reason' END
      FROM (SELECT public.income_invoice_issue(%L, %L, %L, 'single',
              (SELECT jsonb_agg(jsonb_build_object(
                        'start', s -> 'start', 'end', s -> 'end',
                        'bargeld_cents', s -> 'bargeld_cents', 'umsatz_cents', s -> 'umsatz_cents',
                        'trinkgeld_cents', s -> 'trinkgeld_cents', 'aktionen_cents', s -> 'aktionen_cents'))
                 FROM jsonb_array_elements(public.income_invoice_preview(%L, %L, 'single') -> 'segments') AS s)) AS r) AS q
  $f$, md5('ii2:' || p_req)::uuid, p_monday, p_monday + 6, p_monday, p_monday + 6)
$body$;

/* Session A issues and stays open, session B issues and must wait; A then ends
   as p_end says and B commits. */
CREATE OR REPLACE FUNCTION _ii2_race(p_name text, p_a_sql text, p_b_sql text, p_end text,
                                     p_want_a text, p_want_b text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_pid_b integer;
  v_a     text;
BEGIN
  PERFORM _ii2_open(p_name || '_a');
  v_pid_b := _ii2_open(p_name || '_b');
  SELECT t.r INTO v_a FROM dblink(p_name || '_a', p_a_sql) AS t(r text);
  PERFORM _ii2_expect(p_name || ': session A', p_want_a, v_a);
  PERFORM dblink_send_query(p_name || '_b', p_b_sql);
  PERFORM _ii2_expect(p_name || ': session B waits for A', 'true', _ii2_waits(v_pid_b)::text);
  PERFORM dblink_exec(p_name || '_a', p_end);
  PERFORM _ii2_expect(p_name || ': session B afterwards', p_want_b, _ii2_result(p_name || '_b'));
  PERFORM dblink_exec(p_name || '_b', 'COMMIT');
  PERFORM dblink_disconnect(p_name || '_a');
  PERFORM dblink_disconnect(p_name || '_b');
END $$;

-- ─── fixtures (committed) ───────────────────────────────────────────────────

CREATE TEMP TABLE _ii2_settings AS
  SELECT company_id, street, house_number, postal_code, city FROM company_settings
   WHERE company_id = 'c0000000-0000-4000-8000-00000000000a';

UPDATE company_settings SET street = 'Musterweg', house_number = '1', postal_code = '12345', city = 'Musterstadt'
 WHERE company_id = 'c0000000-0000-4000-8000-00000000000a';

INSERT INTO income (description, amount, type, driver_name, date, company_id,
                    source, source_period_start, source_period_end, source_driver_key)
SELECT 'Uber', 100.00, 'umsatz', 'Driver A', d, 'c0000000-0000-4000-8000-00000000000a', 'uber', d, d, 'ii2-driver'
  FROM unnest(ARRAY[date '2024-01-01', date '2024-01-08', date '2024-01-15', date '2024-01-22', date '2024-01-29']) AS d;

INSERT INTO income_invoice_series (company_id, start_number, next_number)
VALUES ('c0000000-0000-4000-8000-00000000000a', 500, 500);

-- ─── the races ──────────────────────────────────────────────────────────────

DO $$ BEGIN
  PERFORM _ii2_race('s1', _ii2_issue_sql(1, '2024-01-01'), _ii2_issue_sql(2, '2024-01-08'), 'COMMIT', '[500]', '[501]');
END $$;
DO $$ BEGIN
  PERFORM _ii2_race('s2', _ii2_issue_sql(3, '2024-01-15'), _ii2_issue_sql(3, '2024-01-15'), 'COMMIT', '[502]', 'replay [502]');
END $$;
DO $$ BEGIN
  PERFORM _ii2_race('s3', _ii2_issue_sql(4, '2024-01-22'), _ii2_issue_sql(5, '2024-01-22'), 'COMMIT', '[503]', 'overlapping_invoice');
END $$;
DO $$ BEGIN
  PERFORM _ii2_race('s4', _ii2_issue_sql(6, '2024-01-29'), _ii2_issue_sql(7, '2024-01-29'), 'ROLLBACK', '[504]', '[504]');
END $$;

-- ─── cleanup and verdict ────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _ii2_expect('the numbers are gapless and the counter follows', '500,501,502,503,504|505',
    (SELECT string_agg(number::text, ',' ORDER BY number) FROM income_invoices
      WHERE company_id = 'c0000000-0000-4000-8000-00000000000a')
    || '|' || (SELECT next_number FROM income_invoice_series
                WHERE company_id = 'c0000000-0000-4000-8000-00000000000a')::text);
END $$;

BEGIN;
ALTER TABLE income_invoices DISABLE TRIGGER income_invoices_guard;
ALTER TABLE income_invoice_documents DISABLE TRIGGER income_invoice_records_guard;
ALTER TABLE income_invoice_series DISABLE TRIGGER income_invoice_records_guard;
DELETE FROM income_invoices WHERE company_id = 'c0000000-0000-4000-8000-00000000000a';
DELETE FROM income_invoice_documents WHERE company_id = 'c0000000-0000-4000-8000-00000000000a';
DELETE FROM income_invoice_series WHERE company_id = 'c0000000-0000-4000-8000-00000000000a';
ALTER TABLE income_invoices ENABLE ALWAYS TRIGGER income_invoices_guard;
ALTER TABLE income_invoice_documents ENABLE ALWAYS TRIGGER income_invoice_records_guard;
ALTER TABLE income_invoice_series ENABLE ALWAYS TRIGGER income_invoice_records_guard;
DELETE FROM income WHERE source_driver_key = 'ii2-driver';
UPDATE company_settings s SET street = o.street, house_number = o.house_number, postal_code = o.postal_code, city = o.city
  FROM _ii2_settings o WHERE s.company_id = o.company_id;
COMMIT;

DO $$
DECLARE
  v_bad  bigint;
  v_list text;
BEGIN
  SELECT count(*), string_agg(format('#%s %s: expected [%s] got [%s]', n, label, expected, actual), E'\n' ORDER BY n)
    INTO v_bad, v_list FROM _ii2_results WHERE NOT ok;
  IF v_bad > 0 THEN
    RAISE EXCEPTION E'income invoices, two sessions: % check(s) differ\n%', v_bad, v_list;
  END IF;
END $$;
