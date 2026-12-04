-- A2-FAS — key-custody role for the authorization-evidence boundary (schema "admin_authz").
--
-- Run AFTER migration 20261210120000_admin_a2_authz_evidence_boundary and AFTER ADMIN_A2_DB_PRIVILEGES.sql, as the
-- database OWNER (the migration role — never the runtime credential), in the same change window:
--
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 \
--     -v authz_role=starfetch_authz -v app_role=starfetch_app -v cli_role=starfetch_admin_cli \
--     -v auditor_role=starfetch_admin_auditor -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql
--
-- The platform team creates the custody role first, WITH SQL (not the Neon Console/API, which adds neon_superuser):
--   CREATE ROLE starfetch_authz NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
--
-- RESULT (exact; checked by ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql and the FAS e2e suite):
--   starfetch_authz  NOLOGIN. Owns schema admin_authz, its tables/sequence and every function in it, so the
--                    SECURITY DEFINER guards run with ITS rights (not the owner's): admin_authz.* plus SELECT on the
--                    nine protected tables (guards and reconciliation read them). Nothing else.
--   starfetch_app    NO privilege on schema admin_authz (no USAGE, no SELECT on evidence_keys/ledger, no EXECUTE).
--                    Guard triggers still fire for it: PostgreSQL does not check EXECUTE/USAGE when firing a trigger.
--   starfetch_admin_cli  same as the app (it seals with the key from its own environment; it never reads the table).
--   starfetch_admin_auditor  USAGE on admin_authz + EXECUTE on verify_ledger, reconcile, ledger_entries only
--                    (read-only, no claims, no key material). No table privilege in admin_authz.
--   PUBLIC           nothing.
--   owner            keeps the ability to SET ROLE starfetch_authz (needed to install/rotate keys with
--                    ADMIN_A2_AUTHZ_KEY_INSTALL.sql) but does NOT inherit its rights. The owner credential is a
--                    break-glass/migration credential and must never be configured in any runtime (see
--                    ADMIN_A2_AUTHZ_BOUNDARY.md §4).
\set ON_ERROR_STOP on
SELECT set_config('starfetch.authz_role', :'authz_role', false),
       set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       set_config('starfetch.auditor_role', :'auditor_role', false) \gset sf_discard_

BEGIN;

-- 1. Preconditions: refuse before changing anything.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  app_r text := current_setting('starfetch.app_role');
  cli_r text := current_setting('starfetch.cli_role');
  aud_r text := current_setting('starfetch.auditor_role');
  bad text;
BEGIN
  IF z IS NULL OR btrim(z) = '' THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: authz_role is required'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = z) THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: role % does not exist (create it with SQL first)', z;
  END IF;
  IF z IN (app_r, cli_r, aud_r) OR z = current_user OR z = session_user THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: the custody role must differ from the runtime, CLI, auditor and owner roles';
  END IF;
  SELECT string_agg(a, ', ') INTO bad FROM pg_roles p,
    LATERAL (VALUES (CASE WHEN p.rolcanlogin THEN 'LOGIN' END), (CASE WHEN p.rolsuper THEN 'SUPERUSER' END),
                    (CASE WHEN p.rolbypassrls THEN 'BYPASSRLS' END), (CASE WHEN p.rolcreaterole THEN 'CREATEROLE' END),
                    (CASE WHEN p.rolcreatedb THEN 'CREATEDB' END), (CASE WHEN p.rolreplication THEN 'REPLICATION' END)) v(a)
   WHERE p.rolname = z AND a IS NOT NULL;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: role % has attributes %', z, bad; END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members am JOIN pg_roles me ON me.oid = am.member WHERE me.rolname = z) THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: role % must not be a member of any role', z;
  END IF;
  -- No runtime-side role may be able to become the custody role.
  SELECT string_agg(pg_get_userbyid(am.member), ', ') INTO bad FROM pg_auth_members am
   WHERE am.roleid = (SELECT oid FROM pg_roles WHERE rolname = z) AND pg_get_userbyid(am.member) IN (app_r, cli_r, aud_r);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: % may assume the custody role', bad; END IF;
  IF to_regnamespace('admin_authz') IS NULL THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: schema admin_authz is missing (apply the A2-FAS migration first)';
  END IF;
  IF NOT pg_has_role(current_user, (SELECT nspowner FROM pg_namespace WHERE nspname = 'admin_authz'), 'USAGE')
     AND (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'admin_authz') <> z THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: run as the owner of schema admin_authz';
  END IF;
END
$$;

-- 2. The owner may SET ROLE to the custody role (needed for ALTER … OWNER and for key installation) without
--    inheriting its rights. PostgreSQL 16+ syntax.
SELECT format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', current_setting('starfetch.authz_role'), current_user) AS sql \gset
:sql;

-- 3. Ownership transfer: schema, tables, sequence, functions.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  r record;
BEGIN
  EXECUTE format('ALTER SCHEMA "admin_authz" OWNER TO %I', z);
  FOR r IN SELECT c.relname, c.relkind FROM pg_class c WHERE c.relnamespace = 'admin_authz'::regnamespace AND c.relkind IN ('r', 'S') LOOP
    EXECUTE format('ALTER %s "admin_authz".%I OWNER TO %I', CASE r.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.relname, z);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p WHERE p.pronamespace = 'admin_authz'::regnamespace LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.sig, z);
  END LOOP;
END
$$;

-- 4. Exact grants.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  app_r text := current_setting('starfetch.app_role');
  cli_r text := current_setting('starfetch.cli_role');
  aud_r text := current_setting('starfetch.auditor_role');
  t text;
BEGIN
  EXECUTE format('REVOKE ALL ON SCHEMA "admin_authz" FROM PUBLIC, %I, %I, %I', app_r, cli_r, aud_r);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA "admin_authz" FROM PUBLIC, %I, %I, %I', app_r, cli_r, aud_r);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA "admin_authz" FROM PUBLIC, %I, %I, %I', app_r, cli_r, aud_r);
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA "admin_authz" FROM PUBLIC, %I, %I, %I', app_r, cli_r, aud_r);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA "admin_authz" REVOKE ALL ON TABLES FROM PUBLIC', z);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA "admin_authz" REVOKE ALL ON FUNCTIONS FROM PUBLIC', z);
  -- The custody role reads the protected tables (guards + reconciliation). Read-only.
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', z);
  FOREACH t IN ARRAY ARRAY['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests', 'staff_role_assignments',
                           'staff_role_approvals', 'staff_accounts', 'staff_mfa_factors', 'staff_password_resets',
                           'staff_auth_challenges'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, z);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', t, z);
  END LOOP;
  -- Auditor: verification and reconciliation functions only.
  EXECUTE format('GRANT USAGE ON SCHEMA "admin_authz" TO %I', aud_r);
  EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz"."verify_ledger"(bigint, bigint) TO %I', aud_r);
  EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz"."reconcile"() TO %I', aud_r);
  EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz"."ledger_entries"(bigint, integer) TO %I', aud_r);
END
$$;

COMMIT;

-- 5. Report.
SELECT n.nspname AS schema, pg_get_userbyid(n.nspowner) AS owner FROM pg_namespace n WHERE n.nspname = 'admin_authz';
SELECT p.proname AS function, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS security_definer
  FROM pg_proc p WHERE p.pronamespace = 'admin_authz'::regnamespace ORDER BY 1;
