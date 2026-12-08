-- A2-FAS — key-custody role for the authorization-evidence boundary (schema "admin_authz").
--
-- Run AFTER migration 20261210120000_admin_a2_authz_evidence_boundary and AFTER ADMIN_A2_DB_PRIVILEGES.sql, as the
-- database OWNER (the migration role — never the runtime credential), in the same change window:
--
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 \
--     -v authz_role=starfetch_authz -v app_role=starfetch_app -v cli_role=starfetch_admin_cli \
--     -v auditor_role=starfetch_admin_auditor -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql
--
-- WHO DOES WHAT (A2 provisioning correction; works for an ordinary owner: NOSUPERUSER, NOCREATEROLE, NOBYPASSRLS):
--   Platform administrator (once, before this script; a role with CREATEROLE + ADMIN on the custody role, or the
--   cluster superuser on a local test machine). Create the custody role WITH SQL (not the Neon Console/API, which adds
--   neon_superuser), then delegate NON-INHERITED membership to the owner. Either form works:
--     CREATE ROLE starfetch_authz NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
--     GRANT starfetch_authz TO <owner> WITH INHERIT FALSE, SET TRUE;               -- recommended (no ADMIN)
--     -- or: GRANT starfetch_authz TO <owner> WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
--     --     (then this script grants the owner SET TRUE itself — the A2-FAS runbook form)
--   This script, connected as the OWNER. Each step names the role that executes it:
--     1. owner          preconditions (refuses before changing anything).
--     2. owner          SET TRUE membership for itself, only if it holds ADMIN instead of SET.
--     3. owner          GRANT USAGE, CREATE ON SCHEMA admin_authz TO custody (the new owner of an object must have
--                       CREATE on its schema). Re-run on a half-transferred state: the custody role grants the owner
--                       USAGE temporarily instead (revoked in step 6).
--     4. owner          ALTER TABLE / SEQUENCE / FUNCTION … OWNER TO custody — while the owner still has USAGE on the
--                       schema (the A2-FAS script transferred the schema FIRST, so a non-superuser owner lost USAGE and
--                       failed with "permission denied for schema admin_authz"; a superuser masked it).
--     5. owner          ALTER SCHEMA admin_authz OWNER TO custody — LAST. The new schema owner needs CREATE on the
--                       database: granted to the custody role for this statement only and revoked immediately.
--     6. CUSTODY ROLE   (SET LOCAL ROLE) every grant/revoke inside admin_authz — only the object owner can make them:
--                       remove the temporary USAGE, revoke everything from PUBLIC/app/CLI/auditor/owner, auditor gets
--                       USAGE + EXECUTE on the three read-only functions.
--     7. owner          the custody role's read access to the nine protected public tables (owner owns them).
--   One transaction: all or nothing. Idempotent: re-running it on a provisioned database changes nothing and needs no
--   key re-installation (keys live in admin_authz.evidence_keys and are never touched here).
--
-- RESULT (exact; checked by ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql and the FAS e2e suite):
--   starfetch_authz  NOLOGIN. Owns schema admin_authz, its tables/sequence and every function in it, so the
--                    SECURITY DEFINER guards run with ITS rights (not the owner's): admin_authz.* plus SELECT on the
--                    nine protected tables (guards and reconciliation read them). No CREATE on the database. Nothing else.
--   starfetch_app    NO privilege on schema admin_authz (no USAGE, no SELECT on evidence_keys/ledger, no EXECUTE).
--                    Guard triggers still fire for it: PostgreSQL does not check EXECUTE/USAGE when firing a trigger.
--   starfetch_admin_cli  same as the app (it seals with the key from its own environment; it never reads the table).
--   starfetch_admin_auditor  USAGE on admin_authz + EXECUTE on verify_ledger, reconcile, ledger_entries only
--                    (read-only, no claims, no key material). No table privilege in admin_authz.
--   PUBLIC           nothing.
--   owner            may SET ROLE starfetch_authz (key installation with ADMIN_A2_AUTHZ_KEY_INSTALL.sql, rollback) but
--                    does NOT inherit its rights and has no privilege in admin_authz of its own. The owner credential
--                    is a break-glass/migration credential and must never be configured in any runtime (see
--                    ADMIN_A2_AUTHZ_BOUNDARY.md §4).
\set ON_ERROR_STOP on
SELECT set_config('starfetch.authz_role', :'authz_role', false),
       set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       set_config('starfetch.auditor_role', :'auditor_role', false) \gset sf_discard_
SELECT format('SET LOCAL ROLE %I', :'authz_role') AS sf_set_custody \gset

BEGIN;

-- 1. [owner] Preconditions: refuse before changing anything.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  app_r text := current_setting('starfetch.app_role');
  cli_r text := current_setting('starfetch.cli_role');
  aud_r text := current_setting('starfetch.auditor_role');
  me text := current_user;
  sup boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = current_user);
  nsp_owner text;
  bad text;
BEGIN
  IF z IS NULL OR btrim(z) = '' THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: authz_role is required'; END IF;
  IF current_user <> session_user THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: connect as the owner role itself (no SET ROLE): session %, current %', session_user, current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = z) THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: role % does not exist (the platform administrator creates it with SQL first)', z;
  END IF;
  IF z IN (app_r, cli_r, aud_r) OR z = me THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: the custody role must differ from the runtime, CLI, auditor and owner roles';
  END IF;
  IF me IN (app_r, cli_r, aud_r) THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: run as the owner role, not as %', me;
  END IF;
  SELECT string_agg(a, ', ') INTO bad FROM pg_roles p,
    LATERAL (VALUES (CASE WHEN p.rolcanlogin THEN 'LOGIN' END), (CASE WHEN p.rolsuper THEN 'SUPERUSER' END),
                    (CASE WHEN p.rolbypassrls THEN 'BYPASSRLS' END), (CASE WHEN p.rolcreaterole THEN 'CREATEROLE' END),
                    (CASE WHEN p.rolcreatedb THEN 'CREATEDB' END), (CASE WHEN p.rolreplication THEN 'REPLICATION' END)) v(a)
   WHERE p.rolname = z AND a IS NOT NULL;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: role % has attributes %', z, bad; END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members am JOIN pg_roles me_r ON me_r.oid = am.member WHERE me_r.rolname = z) THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: role % must not be a member of any role', z;
  END IF;
  -- No runtime-side role may be able to become the custody role.
  SELECT string_agg(pg_get_userbyid(am.member), ', ') INTO bad FROM pg_auth_members am
   WHERE am.roleid = (SELECT oid FROM pg_roles WHERE rolname = z) AND pg_get_userbyid(am.member) IN (app_r, cli_r, aud_r);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: % may assume the custody role', bad; END IF;
  -- Nobody may INHERIT the custody role's rights (the owner least of all).
  SELECT string_agg(DISTINCT pg_get_userbyid(am.member), ', ') INTO bad FROM pg_auth_members am
   WHERE am.roleid = (SELECT oid FROM pg_roles WHERE rolname = z) AND am.inherit_option;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: % inherits the custody role (platform administrator: REVOKE INHERIT OPTION FOR % FROM %)', bad, z, bad;
  END IF;
  -- The owner must be able to act as the custody role: SET membership, or ADMIN to grant itself SET (step 2).
  IF NOT sup AND NOT pg_has_role(me, z, 'SET') AND NOT EXISTS (
       SELECT 1 FROM pg_auth_members am WHERE am.roleid = (SELECT oid FROM pg_roles WHERE rolname = z)
          AND am.member = (SELECT oid FROM pg_roles WHERE rolname = me) AND am.admin_option) THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: % cannot SET ROLE % (platform administrator: GRANT % TO % WITH INHERIT FALSE, SET TRUE)', me, z, z, me;
  END IF;
  IF to_regnamespace('admin_authz') IS NULL THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: schema admin_authz is missing (apply the A2-FAS migration first)';
  END IF;
  SELECT pg_get_userbyid(nspowner) INTO nsp_owner FROM pg_namespace WHERE nspname = 'admin_authz';
  IF nsp_owner NOT IN (me, z) THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: schema admin_authz is owned by % (expected % or %)', nsp_owner, me, z;
  END IF;
  SELECT string_agg(o, ', ') INTO bad FROM (
    SELECT format('%s (%s)', c.oid::regclass, pg_get_userbyid(c.relowner)) o FROM pg_class c
     WHERE c.relnamespace = 'admin_authz'::regnamespace AND pg_get_userbyid(c.relowner) NOT IN (me, z)
    UNION ALL
    SELECT format('%s (%s)', p.oid::regprocedure, pg_get_userbyid(p.proowner)) FROM pg_proc p
     WHERE p.pronamespace = 'admin_authz'::regnamespace AND pg_get_userbyid(p.proowner) NOT IN (me, z)
    UNION ALL
    SELECT format('type %s (%s)', t.oid::regtype, pg_get_userbyid(t.typowner)) FROM pg_type t
     WHERE t.typnamespace = 'admin_authz'::regnamespace AND t.typrelid = 0 AND t.typelem = 0) x;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: objects in admin_authz with an unexpected owner: %', bad; END IF;
  IF EXISTS (SELECT 1 FROM pg_type t WHERE t.typnamespace = 'admin_authz'::regnamespace AND t.typrelid = 0 AND t.typelem = 0) THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: standalone types in admin_authz are not expected by this script';
  END IF;
  -- Step 5 (schema transfer) needs the owner to grant CREATE on the database for one statement.
  IF nsp_owner = me AND NOT sup
     AND NOT has_database_privilege(z, current_database(), 'CREATE')
     AND NOT has_database_privilege(me, current_database(), 'CREATE WITH GRANT OPTION') THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: % is not the owner of database % (run as the database owner)', me, current_database();
  END IF;
  -- Step 7: the owner must own the protected tables and be able to grant USAGE on schema public.
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests',
      'staff_role_assignments', 'staff_role_approvals', 'staff_accounts', 'staff_mfa_factors', 'staff_password_resets',
      'staff_auth_challenges']) t
   WHERE NOT pg_has_role(me, (SELECT relowner FROM pg_class WHERE oid = format('public.%I', t)::regclass), 'USAGE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: % does not own: %', me, bad; END IF;
  IF NOT has_schema_privilege(me, 'public', 'USAGE WITH GRANT OPTION') THEN
    RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: % cannot grant USAGE on schema public (run as the database owner)', me;
  END IF;
END
$$;

-- 2. [owner] SET (not INHERIT) membership for the owner, only when it holds ADMIN instead of SET.
DO $$
DECLARE z text := current_setting('starfetch.authz_role');
BEGIN
  IF NOT pg_has_role(current_user, z, 'SET') THEN
    EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', z, current_user);
  END IF;
END
$$;

-- 3. [owner, or custody role on a half-transferred state] The custody role may create in admin_authz, and the owner
--    keeps USAGE while it transfers its objects.
DO $$
DECLARE z text := current_setting('starfetch.authz_role');
BEGIN
  PERFORM set_config('starfetch.tmp_owner_usage', 'no', true);
  IF (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'admin_authz') = current_user THEN
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA "admin_authz" TO %I', z);
  ELSIF NOT has_schema_privilege(current_user, 'admin_authz', 'USAGE') AND (
        EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'admin_authz'::regnamespace AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user))
     OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'admin_authz'::regnamespace AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user))) THEN
    PERFORM set_config('starfetch.tmp_owner_usage', 'yes', true);
  END IF;
END
$$;
SELECT CASE WHEN current_setting('starfetch.tmp_owner_usage') = 'yes'
            THEN format('SET LOCAL ROLE %I; GRANT USAGE ON SCHEMA "admin_authz" TO %I; RESET ROLE', current_setting('starfetch.authz_role'), current_user)
            ELSE 'SELECT 1' END AS sf_tmp_usage \gset sf_
:sf_sf_tmp_usage;

-- 4. [owner] Ownership of tables, sequence and functions (while the owner still has USAGE on the schema).
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  r record;
BEGIN
  FOR r IN SELECT c.oid::regclass AS rel, c.relkind FROM pg_class c
            WHERE c.relnamespace = 'admin_authz'::regnamespace AND c.relkind IN ('r', 'S') AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I', CASE r.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.rel, z);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
            WHERE p.pronamespace = 'admin_authz'::regnamespace AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.sig, z);
  END LOOP;
END
$$;

-- 5. [owner] Ownership of the schema — last. CREATE on the database for the custody role exists only for this statement.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  granted boolean := false;
BEGIN
  IF (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'admin_authz') = current_user THEN
    IF NOT has_database_privilege(z, current_database(), 'CREATE') THEN
      EXECUTE format('GRANT CREATE ON DATABASE %I TO %I', current_database(), z);
      granted := true;
    END IF;
    EXECUTE format('ALTER SCHEMA "admin_authz" OWNER TO %I', z);
    IF granted THEN EXECUTE format('REVOKE CREATE ON DATABASE %I FROM %I', current_database(), z); END IF;
  END IF;
END
$$;

-- 6. [CUSTODY ROLE] Exact privileges inside admin_authz (only the owner of these objects can grant or revoke them).
:sf_set_custody;
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  app_r text := current_setting('starfetch.app_role');
  cli_r text := current_setting('starfetch.cli_role');
  aud_r text := current_setting('starfetch.auditor_role');
  own_r text := session_user;
BEGIN
  IF current_user <> z THEN RAISE EXCEPTION 'AUTHZ_PRIVILEGES_REFUSED: step 6 must run as %', z; END IF;
  EXECUTE format('REVOKE ALL ON SCHEMA "admin_authz" FROM PUBLIC, %I, %I, %I, %I', app_r, cli_r, aud_r, own_r);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA "admin_authz" FROM PUBLIC, %I, %I, %I, %I', app_r, cli_r, aud_r, own_r);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA "admin_authz" FROM PUBLIC, %I, %I, %I, %I', app_r, cli_r, aud_r, own_r);
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA "admin_authz" FROM PUBLIC, %I, %I, %I, %I', app_r, cli_r, aud_r, own_r);
  EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA "admin_authz" REVOKE ALL ON TABLES FROM PUBLIC';
  EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA "admin_authz" REVOKE ALL ON FUNCTIONS FROM PUBLIC';
  -- Auditor: verification and reconciliation functions only.
  EXECUTE format('GRANT USAGE ON SCHEMA "admin_authz" TO %I', aud_r);
  EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz"."verify_ledger"(bigint, bigint) TO %I', aud_r);
  EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz"."reconcile"() TO %I', aud_r);
  EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz"."ledger_entries"(bigint, integer) TO %I', aud_r);
END
$$;
RESET ROLE;

-- 7. [owner] The custody role reads the protected tables (guards + reconciliation). Read-only.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  t text;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', z);
  FOREACH t IN ARRAY ARRAY['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests', 'staff_role_assignments',
                           'staff_role_approvals', 'staff_accounts', 'staff_mfa_factors', 'staff_password_resets',
                           'staff_auth_challenges'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, z);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', t, z);
  END LOOP;
END
$$;

COMMIT;

-- 8. Report.
SELECT n.nspname AS schema, pg_get_userbyid(n.nspowner) AS owner FROM pg_namespace n WHERE n.nspname = 'admin_authz';
SELECT p.proname AS function, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS security_definer
  FROM pg_proc p WHERE p.pronamespace = 'admin_authz'::regnamespace ORDER BY 1;
