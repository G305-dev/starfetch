-- =============================================================================
-- Starfetch Admin A1 — least-privilege grants for the admin tables
-- (hardening task 9, decision H-13).
--
-- Run as the OWNER (migration) role, after every `prisma migrate deploy` that
-- touches admin tables. Idempotent: it revokes everything on the admin tables
-- from PUBLIC and the three roles, then re-grants exactly the matrix below.
--
--   psql "$OWNER_DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -v app_role=starfetch_app -v cli_role=starfetch_admin_cli \
--     -v auditor_role=starfetch_admin_auditor \
--     -f docs/admin/sql/ADMIN_A1_DB_PRIVILEGES.sql
--
-- The roles (and their passwords) are created by the platform team; no
-- password ever appears in this repository. Investor-table grants of the app
-- role are NOT defined here and are left untouched.
--
-- Refuses to run when:
--   * a role variable is missing, empty, unknown, duplicated or a superuser;
--   * it is executed AS one of the three roles;
--   * one of the three roles owns any relation in schema public, or is a
--     member of a role that owns an admin table (it could SET ROLE and
--     DISABLE TRIGGER);
--   * an expected admin table is missing (migration not applied).
--
-- Grant matrix (S = SELECT, I = INSERT, U = UPDATE, D = DELETE):
--   table                           app_role   cli_role
--   staff_accounts                  S U        S I U
--   staff_invitations               S I U      S I U
--   staff_mfa_factors               S I U      S U
--   staff_recovery_codes            S I U      -
--   staff_auth_challenges           S I U      S U
--   staff_sessions                  S I U      S U
--   staff_step_up_grants            S I U      S U
--   staff_password_resets           S I U      S U
--   staff_recovery_authorizations   S I        -
--   staff_permissions               S          S
--   staff_role_definitions          S          S I
--   staff_role_approvals            S          S I
--   staff_role_assignments          S U        S I
--   admin_audit_events              S I        S I
--   admin_service_nonces            S I D      S D
--   admin_bootstrap_state           S U        S I U
--   auditor_role: SELECT admin_audit_events; EXECUTE admin_audit_chain_first_break().
--   admin_audit_chain_first_break(): EXECUTE for cli_role and auditor_role only.
--
-- SELECT is needed nearly everywhere: Prisma `create` is INSERT … RETURNING,
-- updateMany/deleteMany filter on columns, SELECT … FOR UPDATE also needs
-- UPDATE, and the audit-chain trigger runs with the caller's rights and reads
-- the chain head. The protective triggers stay in place as defence in depth.
-- =============================================================================

\set ON_ERROR_STOP on

\if :{?app_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: -v app_role=<role> is required'; END $$;
\endif
\if :{?cli_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: -v cli_role=<role> is required'; END $$;
\endif
\if :{?auditor_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: -v auditor_role=<role> is required'; END $$;
\endif

SELECT set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       -- (\gset into a throwaway psql variable instead of \g /dev/null: works with psql on Windows, Linux and macOS)
       set_config('starfetch.auditor_role', :'auditor_role', false) \gset sf_discard_

BEGIN;

DO $$
DECLARE
  app_r  text := current_setting('starfetch.app_role');
  cli_r  text := current_setting('starfetch.cli_role');
  aud_r  text := current_setting('starfetch.auditor_role');
  r      text;
  missing text;
  owned  text;
  member_of text;
  expected text[] := ARRAY[
    'staff_accounts','staff_invitations','staff_mfa_factors','staff_recovery_codes',
    'staff_auth_challenges','staff_sessions','staff_step_up_grants','staff_password_resets',
    'staff_recovery_authorizations','staff_permissions','staff_role_definitions',
    'staff_role_approvals','staff_role_assignments','admin_audit_events',
    'admin_service_nonces','admin_bootstrap_state'];
BEGIN
  FOREACH r IN ARRAY ARRAY[app_r, cli_r, aud_r] LOOP
    IF r IS NULL OR btrim(r) = '' THEN
      RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: -v app_role, -v cli_role and -v auditor_role are all required';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: role % does not exist (the platform team creates it)', r;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r AND (rolsuper OR rolbypassrls)) THEN
      RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: role % is a superuser or bypasses RLS', r;
    END IF;
    IF r = current_user OR r = session_user THEN
      RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: run this script as the owner role, not as %', r;
    END IF;
  END LOOP;
  IF app_r = cli_r OR app_r = aud_r OR cli_r = aud_r THEN
    RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: app, cli and auditor roles must be three distinct roles';
  END IF;

  SELECT string_agg(t, ', ') INTO missing
    FROM unnest(expected) t
   WHERE to_regclass(format('public.%I', t)) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: admin tables missing (apply the migrations first): %', missing;
  END IF;

  SELECT string_agg(format('%s owns %s', pg_get_userbyid(c.relowner), c.relname), '; ') INTO owned
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) IN (app_r, cli_r, aud_r);
  IF owned IS NOT NULL THEN
    RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: a runtime role owns relations in public (%). Transfer ownership to the owner role first.', owned;
  END IF;

  SELECT string_agg(DISTINCT format('%s is a member of %s', r2, pg_get_userbyid(c.relowner)), '; ') INTO member_of
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY[app_r, cli_r, aud_r]) r2
   WHERE n.nspname = 'public' AND c.relname = ANY (expected)
     AND pg_has_role(r2, c.relowner, 'MEMBER');
  IF member_of IS NOT NULL THEN
    RAISE EXCEPTION 'ADMIN_PRIVILEGES_REFUSED: a runtime role can assume the table owner (%)', member_of;
  END IF;
END
$$;

-- 1. Reset: nothing on the admin tables for PUBLIC or the three roles.
DO $$
DECLARE
  t text;
  roles text := format('PUBLIC, %I, %I, %I',
    current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'));
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'staff_accounts','staff_invitations','staff_mfa_factors','staff_recovery_codes',
    'staff_auth_challenges','staff_sessions','staff_step_up_grants','staff_password_resets',
    'staff_recovery_authorizations','staff_permissions','staff_role_definitions',
    'staff_role_approvals','staff_role_assignments','admin_audit_events',
    'admin_service_nonces','admin_bootstrap_state'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s', t, roles);
  END LOOP;
END
$$;

-- 2. Re-grant the matrix.
DO $$
DECLARE
  app_r text := current_setting('starfetch.app_role');
  cli_r text := current_setting('starfetch.cli_role');
  aud_r text := current_setting('starfetch.auditor_role');
  g record;
BEGIN
  FOR g IN
    SELECT * FROM (VALUES
      ('staff_accounts',                'SELECT, UPDATE',          'SELECT, INSERT, UPDATE'),
      ('staff_invitations',             'SELECT, INSERT, UPDATE',  'SELECT, INSERT, UPDATE'),
      ('staff_mfa_factors',             'SELECT, INSERT, UPDATE',  'SELECT, UPDATE'),
      ('staff_recovery_codes',          'SELECT, INSERT, UPDATE',  NULL),
      ('staff_auth_challenges',         'SELECT, INSERT, UPDATE',  'SELECT, UPDATE'),
      ('staff_sessions',                'SELECT, INSERT, UPDATE',  'SELECT, UPDATE'),
      ('staff_step_up_grants',          'SELECT, INSERT, UPDATE',  'SELECT, UPDATE'),
      ('staff_password_resets',         'SELECT, INSERT, UPDATE',  'SELECT, UPDATE'),
      ('staff_recovery_authorizations', 'SELECT, INSERT',          NULL),
      ('staff_permissions',             'SELECT',                  'SELECT'),
      ('staff_role_definitions',        'SELECT',                  'SELECT, INSERT'),
      ('staff_role_approvals',          'SELECT',                  'SELECT, INSERT'),
      ('staff_role_assignments',        'SELECT, UPDATE',          'SELECT, INSERT'),
      ('admin_audit_events',            'SELECT, INSERT',          'SELECT, INSERT'),
      ('admin_service_nonces',          'SELECT, INSERT, DELETE',  'SELECT, DELETE'),
      ('admin_bootstrap_state',         'SELECT, UPDATE',          'SELECT, INSERT, UPDATE')
    ) AS m(tbl, app_privs, cli_privs)
  LOOP
    EXECUTE format('GRANT %s ON TABLE public.%I TO %I', g.app_privs, g.tbl, app_r);
    IF g.cli_privs IS NOT NULL THEN
      EXECUTE format('GRANT %s ON TABLE public.%I TO %I', g.cli_privs, g.tbl, cli_r);
    END IF;
  END LOOP;
  EXECUTE format('GRANT SELECT ON TABLE public.admin_audit_events TO %I', aud_r);

  -- Schema: usage only; nobody but the owner may create objects in public.
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM PUBLIC';
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I, %I, %I', app_r, cli_r, aud_r);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I, %I, %I', app_r, cli_r, aud_r);

  -- Chain verifier: CLI and auditor only (the running app never calls it).
  EXECUTE 'REVOKE ALL ON FUNCTION public.admin_audit_chain_first_break() FROM PUBLIC';
  EXECUTE format('REVOKE ALL ON FUNCTION public.admin_audit_chain_first_break() FROM %I', app_r);
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.admin_audit_chain_first_break() TO %I, %I', cli_r, aud_r);
END
$$;

COMMIT;

-- 3. Report the effective admin-table grants (for the change record).
SELECT grantee, table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
  FROM information_schema.role_table_grants
 WHERE table_schema = 'public'
   AND table_name ~ '^(staff_|admin_)'
   AND grantee IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'),
                   current_setting('starfetch.auditor_role'), 'PUBLIC')
 GROUP BY grantee, table_name
 ORDER BY grantee, table_name;
