-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- Phase A8 — privileges of the dedicated EXPORT worker role (bounded, operator-run report / audit export job,
-- CLI `npm run admin:cli -- exports-run --once`). No scheduler; nothing runs unless an operator runs it.
--
-- The worker is a SEPARATE login role (never the runtime, admin CLI, auditor, provisioner, notification worker or custody
-- role). It holds no evidence key. It may:
--   * claim / finish APPROVED export jobs (status, attempts, lease, counts, digest, failure code, timestamps only — the
--     job's report, parameters, requester and approval are immutable: integrity trigger + column grants);
--   * write the bounded CSV artifact of a RUNNING job and purge it after expiry / failure;
--   * read exactly the allow-listed source columns of the four catalogue reports and of the audit export;
--   * append its own SYSTEM audit events (EXPORT_JOB_COMPLETED / EXPORT_JOB_FAILED; the chain trigger needs SELECT).
-- It cannot read secrets, credentials, KYC documents, bank details, balances, journals or custody rows, and cannot
-- write anything else (post-conditions below; ADMIN_A8A9_AUTHZ_GUARDS.sql recognises it by its login role).
--
-- HOW TO RUN (owner role; after migration 31 and ADMIN_A8A9_AUTHZ_GUARDS.sql; the platform team creates the role first:
--   CREATE ROLE starfetch_export_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '<generated>';)
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v worker_role=starfetch_export_worker -f ADMIN_A8A9_EXPORT_WORKER_PRIVILEGES.sql
-- Idempotent (revoke-all, then grant). Prints the resulting grants.
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
\set ON_ERROR_STOP on
\if :{?worker_role}
\else
  \echo 'A8A9_EXPORT_WORKER_REFUSED: -v worker_role=<role> is required'
  \quit 3
\endif
SELECT set_config('starfetch.worker_role', :'worker_role', false) \gset sf_discard_
BEGIN;
DO $$
DECLARE
  r text := current_setting('starfetch.worker_role');
  bad text;
BEGIN
  IF r IS NULL OR btrim(r) = '' THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: worker_role is empty'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
    RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: role % does not exist (the platform team creates it with SQL)', r;
  END IF;
  IF r = current_user OR r = session_user THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: run as the owner role, not as %', r; END IF;
  IF r IN ('starfetch_app', 'starfetch_admin_cli', 'starfetch_admin_auditor', 'starfetch_authz', 'starfetch_account_provisioner', 'starfetch_notification_worker') THEN
    RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: % is an existing role; the export worker must be a dedicated role', r;
  END IF;
  SELECT string_agg(a, ', ') INTO bad FROM pg_roles p,
    LATERAL (VALUES (CASE WHEN p.rolsuper THEN 'SUPERUSER' END), (CASE WHEN p.rolbypassrls THEN 'BYPASSRLS' END),
                    (CASE WHEN p.rolcreaterole THEN 'CREATEROLE' END), (CASE WHEN p.rolcreatedb THEN 'CREATEDB' END),
                    (CASE WHEN p.rolreplication THEN 'REPLICATION' END), (CASE WHEN NOT p.rolcanlogin THEN 'NOLOGIN' END),
                    (CASE WHEN p.rolinherit THEN 'INHERIT' END)) v(a)
   WHERE p.rolname = r AND a IS NOT NULL;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: role % has attributes %', r, bad; END IF;
  WITH RECURSIVE m(roleid) AS (
    SELECT am.roleid FROM pg_auth_members am JOIN pg_roles me ON me.oid = am.member WHERE me.rolname = r
    UNION SELECT am.roleid FROM pg_auth_members am JOIN m ON am.member = m.roleid)
  SELECT string_agg(pg_get_userbyid(roleid), ', ') INTO bad FROM m;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: role % is a member of % (recreate it with SQL)', r, bad; END IF;
  -- Same PostgreSQL 16+ / Neon rule as A7: a bootstrap-granted administrative-only membership
  -- to the actual database owner is allowed; no role may inherit or SET the export identity.
  SELECT string_agg(pg_get_userbyid(am.member), ', ') INTO bad FROM pg_auth_members am
   WHERE am.roleid = (SELECT oid FROM pg_roles WHERE rolname = r)
     AND NOT (am.member = (SELECT datdba FROM pg_database WHERE datname = current_database())
       AND am.grantor = 10::oid AND am.admin_option AND NOT am.inherit_option AND NOT am.set_option);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: unexpected incoming memberships for %: %', r, bad; END IF;
  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = r);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: role % owns relations (%)', r, bad; END IF;
  IF has_schema_privilege(r, 'admin_authz', 'USAGE') OR has_schema_privilege(r, 'admin_authz', 'CREATE') THEN
    RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: role % holds a privilege on the custody schema admin_authz', r;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'admin_authz'::regnamespace AND proname = 'guard_report_export_jobs') THEN
    RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: install ADMIN_A8A9_AUTHZ_GUARDS.sql first (the worker must never meet unguarded export tables)';
  END IF;
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['report_export_jobs', 'report_export_artifacts', 'admin_audit_events', 'staff_accounts',
      'staff_role_assignments', 'staff_mfa_factors', 'admin_approval_requests', 'investment_accounts', 'notification_deliveries']) t
   WHERE to_regclass(format('public.%I', t)) IS NULL OR NOT pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = format('public.%I', t)::regclass), 'USAGE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: missing (apply the migrations) or not owned by %: %', current_user, bad; END IF;
END
$$;

DO $$
DECLARE
  r text := current_setting('starfetch.worker_role');
  t text;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
  END LOOP;
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', r);
  -- Direct sequence / function grants are removed too (function EXECUTE that PUBLIC holds is checked below, not revoked
  -- schema-wide: revoking it from PUBLIC would change A1-A5 runtime behaviour).
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', r);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), r);

  -- Report sources: exactly the catalogue columns (a8a9.constants.ts REPORT_CATALOGUE / AUDIT_EXPORT_COLUMNS), read-only.
  EXECUTE format('GRANT SELECT ("id", "status", "createdAt", "lastLoginAt") ON TABLE public."staff_accounts" TO %I', r);
  EXECUTE format('GRANT SELECT ("staffAccountId", "roleKey", "status") ON TABLE public."staff_role_assignments" TO %I', r);
  EXECUTE format('GRANT SELECT ("staffAccountId", "status") ON TABLE public."staff_mfa_factors" TO %I', r);
  EXECUTE format('GRANT SELECT ("id", "action", "targetType", "status", "makerStaffId", "checkerStaffId", "createdAt", "decidedAt") ON TABLE public."admin_approval_requests" TO %I', r);
  EXECUTE format('GRANT SELECT ("accountReference", "status", "ownerKind", "currency", "activatedAt", "closedAt", "createdAt") ON TABLE public."investment_accounts" TO %I', r);
  EXECUTE format('GRANT SELECT ("channel", "status", "queuedAt") ON TABLE public."notification_deliveries" TO %I', r);
  -- Audit export source + its own SYSTEM completion events (the chain trigger reads the last sequence / hash: whole-row SELECT).
  EXECUTE format('GRANT SELECT, INSERT ON TABLE public."admin_audit_events" TO %I', r);
  -- Export state machine (integrity trigger + ADMIN_A8A9_AUTHZ_GUARDS.sql: worker login role only).
  EXECUTE format('GRANT SELECT, UPDATE ("status", "attempts", "leaseOwner", "leaseUntil", "rowCount", "byteCount", "contentSha256", "failureCode", "startedAt", "completedAt", "expiresAt", "version") ON TABLE public."report_export_jobs" TO %I', r);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ("content", "purgedAt") ON TABLE public."report_export_artifacts" TO %I', r);
END
$$;

-- Post-conditions on the EFFECTIVE privileges (direct grants plus anything held through PUBLIC). Any failure aborts the
-- transaction, so a half-hardened worker identity is never left behind.
DO $$
DECLARE
  r text := current_setting('starfetch.worker_role');
  bad text;
BEGIN
  -- No DELETE / TRUNCATE / REFERENCES / TRIGGER anywhere in public (exports are append-and-transition only).
  SELECT string_agg(c.relname || ':' || p, ', ') INTO bad
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, unnest(ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS x(p)
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND has_table_privilege(r, c.oid, p);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: effective privileges (direct or via PUBLIC) exceed the worker set: %', bad; END IF;
  -- Writes only where intended (catches a PUBLIC INSERT / UPDATE grant on any other relation).
  SELECT string_agg(c.relname || ':' || p, ', ') INTO bad
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, unnest(ARRAY['INSERT', 'UPDATE']) AS x(p)
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
     AND c.relname NOT IN ('report_export_jobs', 'report_export_artifacts', 'admin_audit_events')
     AND (has_table_privilege(r, c.oid, p) OR has_any_column_privilege(r, c.oid, p));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: the worker could write outside the export tables: %', bad; END IF;
  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'S' AND (has_sequence_privilege(r, c.oid, 'USAGE') OR has_sequence_privilege(r, c.oid, 'UPDATE') OR has_sequence_privilege(r, c.oid, 'SELECT'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: sequence privileges (direct or via PUBLIC): %', bad; END IF;
  -- No callable SECURITY DEFINER function (trigger functions cannot be called directly and are excluded).
  SELECT string_agg(s.nspname || '.' || p.proname, ', ') INTO bad FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE p.prosecdef AND p.prorettype <> 'trigger'::regtype AND s.nspname NOT IN ('pg_catalog', 'information_schema')
     AND has_schema_privilege(r, s.oid, 'USAGE') AND has_function_privilege(r, p.oid, 'EXECUTE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: callable SECURITY DEFINER functions: %', bad; END IF;
  -- Default privileges must not hand future objects to the worker or to PUBLIC in public / admin_authz.
  SELECT string_agg(format('%s/%s', COALESCE(n.nspname, '*'), d.defaclobjtype), ', ') INTO bad
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
   WHERE (n.nspname IS NULL OR n.nspname IN ('public', 'admin_authz')) AND d.defaclobjtype IN ('r', 'S')
     AND (a.grantee = 0 OR a.grantee = (SELECT oid FROM pg_roles WHERE rolname = r));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: default privileges grant future tables / sequences to the worker or PUBLIC: %', bad; END IF;
  IF has_schema_privilege(r, 'public', 'CREATE') OR has_schema_privilege(r, 'admin_authz', 'USAGE') THEN
    RAISE EXCEPTION 'A8A9_EXPORT_WORKER_REFUSED: CREATE on public or custody schema access (direct or via PUBLIC)';
  END IF;
  RAISE NOTICE 'A8A9_EXPORT_WORKER_PRIVILEGES_OK: effective privileges of % verified (no delete/truncate, export-only writes, no sequences, no callable SECURITY DEFINER, no default privileges)', r;
END
$$;
COMMIT;

SELECT 'table' AS kind, table_name AS object, string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privileges
  FROM information_schema.table_privileges WHERE grantee = :'worker_role' AND table_schema = 'public' GROUP BY table_name
UNION ALL
SELECT 'columns', table_name || '.' || privilege_type, string_agg(column_name, ', ' ORDER BY column_name)
  FROM information_schema.column_privileges WHERE grantee = :'worker_role' AND table_schema = 'public'
   AND table_name NOT IN (SELECT table_name FROM information_schema.table_privileges tp
                           WHERE tp.grantee = :'worker_role' AND tp.table_schema = 'public' AND tp.privilege_type = column_privileges.privilege_type)
 GROUP BY table_name, privilege_type
 ORDER BY 1, 2;
