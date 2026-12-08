-- ════════════════════════════════════════════════════════════════════════════
--  The support-write audit hides a note's ride addresses (owner default D10)
-- ════════════════════════════════════════════════════════════════════════════
--
--  20261208110000 stores the pick-up and drop-off address of the ride a note is
--  about, in `ride_from` and `ride_to`, on `driver_notes` and on
--  `partner_note_submissions`. Both are location data about a named driver's
--  work. `app_private.support_write_redaction_pattern()` did not name them, so a
--  platform agent's write inside a support session copied both addresses into
--  the audit log (a value up to 1 KiB is copied as it is).
--
--  This file adds the two columns to both tables' arms, so the audit row reads
--  `{"redacted": true}` for them, like pay and absence notes. Left in clear, as
--  before: `ride_offer_uuid` (the partner's id of the offer, not a person) and
--  the two instants.
--
--  The function is not retyped: it is read from the catalogue, the two arms are
--  widened by a replacement whose anchor must occur exactly once, and the
--  pattern of fourteen tables is compared before and after, so every other
--  table is character for character what it was. Widening this function is a
--  data-protection decision, which is why the owner's default is recorded here.
--
--  No SCHEMA_EPOCH bump: a wider pattern only hides more.

DO $splice$
DECLARE
  -- Each occurs exactly once in the live definition. The first is the
  -- driver_notes arm (20261022150000), the second the partner_note_submissions
  -- arm (20261023180000); the closing quote after rejected_reason keeps the
  -- second from matching inside the first.
  c_dn_old CONSTANT text := '''note_text|rejected_reason|latitude|longitude''';
  c_dn_new CONSTANT text := '''note_text|rejected_reason|latitude|longitude|ride_from|ride_to''';
  c_ps_old CONSTANT text := '''note_text|rejected_reason''';
  c_ps_new CONSTANT text := '''note_text|rejected_reason|ride_from|ride_to''';
  c_tables CONSTANT text[] := ARRAY[
    'salaries', 'salary_payments', 'salary_cash_receipts', 'cash_movements',
    'planning_run_adjustments', 'historical_reconciliation_wh_drivers',
    'driver_notes', 'document_variables',
    'partner_note_submissions', 'partner_receipt_submissions',
    'drivers', 'receipts', 'no_such_table'];
  v_oid    regprocedure;
  v_def    text;
  v_before jsonb;
  v_after  jsonb;
  v_want   text;
  v_t      text;
BEGIN
  v_oid := pg_catalog.to_regprocedure('app_private.support_write_redaction_pattern(text)');
  IF v_oid IS NULL THEN
    RAISE EXCEPTION '20261208120000: app_private.support_write_redaction_pattern(text) does not exist';
  END IF;
  v_def := pg_catalog.pg_get_functiondef(v_oid);

  IF pg_catalog.strpos(v_def, 'ride_from') > 0 THEN
    RAISE NOTICE '20261208120000: the redaction pattern already names ride_from; nothing spliced';
    RETURN;
  END IF;

  IF (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, c_dn_old, ''))) / pg_catalog.length(c_dn_old) <> 1
     OR (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, c_ps_old, ''))) / pg_catalog.length(c_ps_old) <> 1 THEN
    RAISE EXCEPTION
      '20261208120000: expected each of the driver_notes and partner_note_submissions arms exactly once. The function was changed since 20261023180000; extend it by hand rather than guess.';
  END IF;

  SELECT jsonb_object_agg(t, app_private.support_write_redaction_pattern(t))
    INTO v_before FROM unnest(c_tables) AS t;

  EXECUTE pg_catalog.replace(pg_catalog.replace(v_def, c_dn_old, c_dn_new), c_ps_old, c_ps_new);

  SELECT jsonb_object_agg(t, app_private.support_write_redaction_pattern(t))
    INTO v_after FROM unnest(c_tables) AS t;

  FOREACH v_t IN ARRAY c_tables LOOP
    v_want := CASE v_t
      WHEN 'driver_notes' THEN
        pg_catalog.replace(v_before ->> v_t, 'latitude|longitude)$', 'latitude|longitude|ride_from|ride_to)$')
      WHEN 'partner_note_submissions' THEN
        pg_catalog.replace(v_before ->> v_t, 'note_text|rejected_reason)$', 'note_text|rejected_reason|ride_from|ride_to)$')
      ELSE v_before ->> v_t END;
    IF v_after ->> v_t IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION
        '20261208120000: the redaction pattern for % is not what the splice intended | expected: % | actual: %',
        v_t, v_want, coalesce(v_after ->> v_t, '<null>');
    END IF;
  END LOOP;
END
$splice$;

REVOKE ALL ON FUNCTION app_private.support_write_redaction_pattern(text)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION app_private.support_write_redaction_pattern(text) IS
  'The columns of a table whose values the support-write audit never copies, as '
  'one regular expression: pay, identifiers beyond the name, gender and the free '
  'text about a person''s pay, absence or report (20260920110000; the driver '
  'note''s reason and position 20261022150000; both partner submission tables '
  '20261023180000; a note''s ride addresses 20261208120000).';

-- ─── self-check ─────────────────────────────────────────────────────────────

DO $check$
DECLARE
  c_generic CONSTANT text :=
    '^(?!.*_id$).*(salary|gehalt|payroll|gross|brutto|netto|hourly_rate|payout|bank_account|tax_id|steuer|sozialversicherung|social_security|birth|geburt|personalnummer|gender)'
    || '|^(?!.*_id$)(.*_)?(iban|bic)(_.*)?$';
  c_arms CONSTANT text[][] := ARRAY[
    ['salaries',
     'calc_revenue|calc_tips|amount_due|total_paid|remaining_balance|additional_net_payment_amount|notes|additional_payment_note'],
    ['salary_payments',                      'amount|description'],
    ['salary_cash_receipts',
     'amount|due_amount|paid_cash_manual_before|paid_cash_weekly_before|paid_cash_receipts_before|paid_bank_before|remaining_before|remaining_after'],
    ['cash_movements',                       'amount'],
    ['planning_run_adjustments',             'amount'],
    ['historical_reconciliation_wh_drivers', 'total_amount_cents'],
    ['document_variables',                   'value|default_value'],
    ['partner_receipt_submissions',          'rejected_reason'],
    ['driver_notes',                         'note_text|rejected_reason|latitude|longitude|ride_from|ride_to'],
    ['partner_note_submissions',             'note_text|rejected_reason|ride_from|ride_to']];
  v_oid regprocedure := pg_catalog.to_regprocedure('app_private.support_write_redaction_pattern(text)');
  v_role text;
  v_c text;
  i int;
BEGIN
  IF app_private.support_write_redaction_pattern('no_such_table') IS DISTINCT FROM c_generic THEN
    RAISE EXCEPTION 'self-check 1: a table with no arm is no longer screened by exactly the two generic alternatives';
  END IF;
  FOR i IN 1 .. array_length(c_arms, 1) LOOP
    IF app_private.support_write_redaction_pattern(c_arms[i][1])
       IS DISTINCT FROM c_generic || '|^(' || c_arms[i][2] || ')$' THEN
      RAISE EXCEPTION 'self-check 2: the arm for % is not %. It answers: %',
        c_arms[i][1], c_arms[i][2], app_private.support_write_redaction_pattern(c_arms[i][1]);
    END IF;
  END LOOP;
  FOREACH v_c IN ARRAY ARRAY['ride_from', 'ride_to'] LOOP
    IF NOT (v_c ~ app_private.support_write_redaction_pattern('driver_notes'))
       OR NOT (v_c ~ app_private.support_write_redaction_pattern('partner_note_submissions')) THEN
      RAISE EXCEPTION 'self-check 3: % is not redacted on both note tables', v_c;
    END IF;
  END LOOP;
  FOREACH v_c IN ARRAY ARRAY['ride_offer_uuid', 'ride_ordered_at', 'ride_requested_at'] LOOP
    IF v_c ~ app_private.support_write_redaction_pattern('driver_notes')
       OR v_c ~ app_private.support_write_redaction_pattern('partner_note_submissions') THEN
      RAISE EXCEPTION 'self-check 4: % is redacted, and this file leaves it in clear', v_c;
    END IF;
  END LOOP;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF pg_catalog.has_function_privilege(v_role, v_oid::oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'self-check 5: % may execute the redaction pattern', v_role;
    END IF;
  END LOOP;
  RAISE NOTICE '20261208120000: self-check passed';
END
$check$;
