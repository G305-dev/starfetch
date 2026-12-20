-- A2-FAS — read-only POSITIVE verification of the authorization-evidence boundary configuration. Run as the owner
-- (or any role that can read the catalogs) after ADMIN_A2_AUTHZ_PRIVILEGES.sql. Changes nothing (ends in ROLLBACK), so it
-- is also the check for an already-provisioned database:
--
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v app_role=starfetch_app \
--     -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql
--
-- Raises AUTHZ_PRIVILEGES_MISMATCH listing every difference; prints AUTHZ_PRIVILEGES_VERIFIED otherwise.
\set ON_ERROR_STOP on
SELECT set_config('starfetch.authz_role', :'authz_role', false),
       set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       set_config('starfetch.auditor_role', :'auditor_role', false) \gset sf_discard_
BEGIN;
-- Object privileges are checked by OID: a name like 'admin_authz.x' would need USAGE on admin_authz for the role running
-- this check, which the (non-superuser) owner correctly does not have.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  app_r text := current_setting('starfetch.app_role');
  cli_r text := current_setting('starfetch.cli_role');
  aud_r text := current_setting('starfetch.auditor_role');
  diffs text[] := '{}';
  r record; who text; p text; t text;
  read_only text[] := '{}';  -- unguarded tables the custody guards read (SELECT only)
  protected text[] := ARRAY['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests', 'staff_role_assignments',
                            'staff_role_approvals', 'staff_accounts', 'staff_mfa_factors', 'staff_password_resets',
                            'staff_auth_challenges'];
  -- a7_monitor_stats(): A7 outbox aggregates (counts / ages only) for the independent monitor; present only once
  -- ADMIN_A7_AUTHZ_GUARDS.sql is installed (an absent function is simply not enumerated below).
  auditor_fns text[] := ARRAY['admin_authz.verify_ledger(bigint,bigint)', 'admin_authz.reconcile()', 'admin_authz.ledger_entries(bigint,integer)',
                              'admin_authz.a7_monitor_stats()'];
BEGIN
  -- Phase A3: once its migration exists, the A3 tables are protected too (custody SELECT + custody guard).
  IF to_regclass('public.investment_accounts') IS NOT NULL THEN
    protected := protected || ARRAY['investment_account_backfill_runs', 'investment_accounts', 'investment_account_quarantine',
                                    'investor_deactivations', 'bank_account_records', 'portfolios'];
    FOR r IN SELECT c.relname, t.tgname, p.pronamespace::regnamespace::text nsp, t.tgenabled
               FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
              WHERE c.relnamespace = 'public'::regnamespace AND t.tgname LIKE 'zz_authz_evidence_guard%'
                AND c.relname IN ('investment_account_backfill_runs', 'investment_accounts', 'investment_account_quarantine',
                                  'investor_deactivations', 'bank_account_records', 'portfolios') LOOP
      IF r.nsp <> 'admin_authz' THEN
        diffs := diffs || format('%s.%s still uses the fail-closed placeholder (run ADMIN_A3_AUTHZ_GUARDS.sql)', r.relname, r.tgname);
      END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.portfolios'::regclass AND t.tgname = 'zz_authz_evidence_guard_insert' AND t.tgenabled = 'O') THEN
      diffs := diffs || 'zz_authz_evidence_guard_insert missing or not enabled on portfolios'::text;
    END IF;
  END IF;
  -- Phase A4/A5: once its migration exists, the A4/A5 tables are protected too. Until ADMIN_A4A5_AUTHZ_GUARDS.sql runs
  -- they carry the fail-closed placeholder (every write refused), which this check reports as a difference.
  IF to_regclass('public.ledger_journals') IS NOT NULL THEN
    protected := protected || ARRAY['products', 'product_term_versions', 'investments', 'investment_maturities', 'financial_transactions',
                                    'financial_settlements', 'ledger_journals', 'ledger_reservations', 'ledger_currencies', 'bank_statements',
                                    'reconciliation_items'];
    IF to_regclass('public.investment_redemptions') IS NOT NULL THEN
      protected := protected || ARRAY['investment_redemptions', 'investment_rollovers'];
    END IF;
    IF to_regclass('public.investment_interest_periods') IS NOT NULL THEN
      protected := protected || ARRAY['investment_interest_periods', 'money_flow_verifications'];
    END IF;
    -- Operational closeout (m30): the guarded WHT batches; allocations and release decisions are custody read-only.
    IF to_regclass('public.wht_remittance_batches') IS NOT NULL THEN
      protected := protected || ARRAY['wht_remittance_batches'];
      FOREACH t IN ARRAY ARRAY['wht_remittance_allocations', 'a4a5_release_decisions'] LOOP
        read_only := read_only || t;
        IF NOT has_table_privilege(z, format('public.%I', t), 'SELECT') THEN diffs := diffs || format('%s lacks SELECT on %s', z, t); END IF;
      END LOOP;
    END IF;
    FOR r IN SELECT c.relname, t.tgname, p.pronamespace::regnamespace::text nsp
               FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
              WHERE c.relnamespace = 'public'::regnamespace AND t.tgname = 'zz_authz_evidence_guard'
                AND c.relname IN ('products', 'product_term_versions', 'investments', 'investment_maturities', 'financial_transactions',
                                  'financial_settlements', 'ledger_journals', 'ledger_reservations', 'ledger_currencies', 'bank_statements',
                                  'reconciliation_items', 'investment_redemptions', 'investment_rollovers', 'investment_interest_periods',
                                  'money_flow_verifications', 'wht_remittance_batches') LOOP
      IF r.nsp <> 'admin_authz' THEN
        diffs := diffs || format('%s.%s still uses the fail-closed placeholder (run ADMIN_A4A5_AUTHZ_GUARDS.sql)', r.relname, r.tgname);
      END IF;
    END LOOP;
    -- Unguarded tables the custody role reads (SELECT only): bank_statement_lines (reconciliation-item guard: import
    -- transaction binding) and ledger_entries / ledger_positions (independent financial reconciliation, CC-19:
    -- entries digests, journal balance and positions re-derived from entries + reservations).
    FOREACH t IN ARRAY ARRAY['bank_statement_lines', 'ledger_entries', 'ledger_positions'] LOOP
      read_only := read_only || t;
      IF NOT has_table_privilege(z, format('public.%I', t), 'SELECT') THEN
        diffs := diffs || format('%s lacks SELECT on %s', z, t);
      END IF;
      IF has_table_privilege(z, format('public.%I', t), 'INSERT') OR has_table_privilege(z, format('public.%I', t), 'UPDATE')
         OR has_table_privilege(z, format('public.%I', t), 'DELETE') THEN
        diffs := diffs || format('%s may write %s', z, t);
      END IF;
    END LOOP;
  END IF;
  -- Phase A7: once migration 29 exists, the ten A7 tables are protected too (placeholder = difference until
  -- ADMIN_A7_AUTHZ_GUARDS.sql runs).
  IF to_regclass('public.notification_deliveries') IS NOT NULL THEN
    protected := protected || ARRAY['notification_templates', 'notification_template_versions', 'notification_requests', 'notification_request_versions',
                                    'notification_settings_versions', 'notification_events', 'notification_messages', 'notification_deliveries',
                                    'notification_delivery_attempts', 'marketing_consent_events'];
    FOREACH t IN ARRAY ARRAY['notification_templates', 'notification_template_versions', 'notification_requests', 'notification_request_versions',
                             'notification_settings_versions', 'notification_events', 'notification_messages', 'notification_deliveries',
                             'notification_delivery_attempts', 'marketing_consent_events'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_trigger tg JOIN pg_proc p ON p.oid = tg.tgfoid
                      WHERE tg.tgrelid = format('public.%I', t)::regclass AND tg.tgname = 'zz_authz_evidence_guard' AND tg.tgenabled = 'O'
                        AND p.pronamespace = 'admin_authz'::regnamespace) THEN
        diffs := diffs || format('%s.zz_authz_evidence_guard missing or still the fail-closed placeholder (run ADMIN_A7_AUTHZ_GUARDS.sql)', t);
      END IF;
    END LOOP;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = z AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb) THEN
    diffs := diffs || format('%s must exist as NOLOGIN without privileged attributes', z);
  END IF;
  IF (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'admin_authz') IS DISTINCT FROM z THEN
    diffs := diffs || format('schema admin_authz is not owned by %s', z);
  END IF;
  FOR r IN SELECT c.relname, pg_get_userbyid(c.relowner) o FROM pg_class c WHERE c.relnamespace = 'admin_authz'::regnamespace AND c.relkind IN ('r','S') LOOP
    IF r.o <> z THEN diffs := diffs || format('admin_authz.%s owned by %s', r.relname, r.o); END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure::text sig, pg_get_userbyid(p.proowner) o, p.prosecdef d, p.proconfig cfg FROM pg_proc p WHERE p.pronamespace = 'admin_authz'::regnamespace LOOP
    IF r.o <> z THEN diffs := diffs || format('%s owned by %s', r.sig, r.o); END IF;
    IF r.d AND NOT ('search_path=pg_catalog, pg_temp' = ANY (coalesce(r.cfg, '{}'))) THEN
      diffs := diffs || format('%s is SECURITY DEFINER without a pinned search_path', r.sig);
    END IF;
  END LOOP;
  -- Runtime-side roles: nothing in admin_authz.
  FOREACH who IN ARRAY ARRAY[app_r, cli_r, 'public'] LOOP
    IF has_schema_privilege(who, 'admin_authz', 'USAGE') OR has_schema_privilege(who, 'admin_authz', 'CREATE') THEN
      diffs := diffs || format('%s has a privilege on schema admin_authz', who);
    END IF;
    FOR r IN SELECT p.oid, p.oid::regprocedure::text sig FROM pg_proc p WHERE p.pronamespace = 'admin_authz'::regnamespace LOOP
      IF has_function_privilege(who, r.oid, 'EXECUTE') THEN diffs := diffs || format('%s can EXECUTE %s', who, r.sig); END IF;
    END LOOP;
  END LOOP;
  -- Every role except the custody role: no table privilege in admin_authz.
  FOREACH who IN ARRAY ARRAY[app_r, cli_r, aud_r, 'public'] LOOP
    FOR r IN SELECT c.oid, c.relname FROM pg_class c WHERE c.relnamespace = 'admin_authz'::regnamespace AND c.relkind = 'r' LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
        IF has_table_privilege(who, r.oid, p) THEN diffs := diffs || format('%s has %s on admin_authz.%s', who, p, r.relname); END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  -- Auditor: exactly the three read-only functions.
  FOR r IN SELECT p.oid, p.oid::regprocedure::text sig FROM pg_proc p WHERE p.pronamespace = 'admin_authz'::regnamespace LOOP
    IF has_function_privilege(aud_r, r.oid, 'EXECUTE') <> (r.sig = ANY (auditor_fns)) THEN
      diffs := diffs || format('auditor EXECUTE on %s: expected %s', r.sig, (r.sig = ANY (auditor_fns))::text);
    END IF;
  END LOOP;
  -- Custody role: SELECT only on the protected tables; no write anywhere in public.
  FOREACH t IN ARRAY protected LOOP
    IF NOT has_table_privilege(z, format('public.%I', t), 'SELECT') THEN diffs := diffs || format('%s lacks SELECT on %s', z, t); END IF;
  END LOOP;
  FOR r IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m') LOOP
    FOREACH p IN ARRAY ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES'] LOOP
      IF has_table_privilege(z, format('public.%I', r.relname), p) THEN diffs := diffs || format('%s has %s on public.%s', z, p, r.relname); END IF;
    END LOOP;
    IF has_table_privilege(z, format('public.%I', r.relname), 'SELECT') AND NOT (r.relname = ANY (protected || read_only)) THEN
      diffs := diffs || format('%s has SELECT on unprotected public.%s', z, r.relname);
    END IF;
  END LOOP;
  -- No runtime-side role can assume the custody role.
  FOR r IN SELECT pg_get_userbyid(am.member) m FROM pg_auth_members am WHERE am.roleid = (SELECT oid FROM pg_roles WHERE rolname = z) LOOP
    IF r.m IN (app_r, cli_r, aud_r) THEN diffs := diffs || format('%s is a member of %s', r.m, z); END IF;
  END LOOP;
  -- A2 provisioning correction: no leftover CREATE on the database (granted only for the schema transfer), nobody
  -- inherits the custody role, and its members (the owner) hold no privilege in admin_authz of their own.
  IF has_database_privilege(z, current_database(), 'CREATE') THEN
    diffs := diffs || format('%s has CREATE on database %s', z, current_database());
  END IF;
  FOR r IN SELECT DISTINCT pg_get_userbyid(am.member) m, bool_or(am.inherit_option) OVER (PARTITION BY am.member) i, mr.rolsuper s
             FROM pg_auth_members am JOIN pg_roles mr ON mr.oid = am.member
            WHERE am.roleid = (SELECT oid FROM pg_roles WHERE rolname = z) LOOP
    IF r.i THEN diffs := diffs || format('%s inherits the rights of %s (membership must be INHERIT FALSE)', r.m, z); END IF;
    IF NOT r.s AND NOT r.i AND (has_schema_privilege(r.m, 'admin_authz', 'USAGE') OR has_schema_privilege(r.m, 'admin_authz', 'CREATE')) THEN
      diffs := diffs || format('custody member %s has its own privilege on schema admin_authz', r.m);
    END IF;
  END LOOP;
  -- Guards installed and enabled (tgenabled 'O' = origin/local: fires for every normal session).
  FOREACH t IN ARRAY protected LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = format('public.%I', t)::regclass AND g.tgname = 'zz_authz_evidence_guard' AND g.tgenabled = 'O') THEN
      diffs := diffs || format('zz_authz_evidence_guard missing or not enabled on %s', t);
    END IF;
  END LOOP;
  IF array_length(diffs, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_MISMATCH (% differences):%', array_length(diffs, 1), E'\n  - ' || array_to_string(diffs, E'\n  - ');
  END IF;
  RAISE NOTICE 'AUTHZ_PRIVILEGES_VERIFIED: custody role %, % guards enabled, runtime/CLI have no access to admin_authz, auditor has 3 read-only functions', z, array_length(protected, 1);
END
$$;
ROLLBACK;
