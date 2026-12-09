-- =============================================================================
-- Starfetch Phase A3 (acceptance correction P0-2) — least-privilege grants for the ACCOUNT PROVISIONING role
-- (default name starfetch_account_provisioner) that runs the initial backfill and the recurring reconciliation:
--
--   node dist/admin-cli/main.js investment-accounts-backfill  --i-am-the-authorized-operator --operator … --approval-ref …
--   node dist/admin-cli/main.js investment-accounts-reconcile --i-am-the-authorized-operator --operator … --approval-ref …
--   node dist/admin-cli/main.js investment-accounts-backfill-verify
--
-- Run as the MIGRATION/OWNER role after `prisma migrate deploy`, ADMIN_A2_DB_PRIVILEGES.sql and
-- ADMIN_A3_AUTHZ_GUARDS.sql (re-run after every migration, like the A2 matrix):
--
--   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v provisioner_role=starfetch_account_provisioner \
--        -f docs/admin/sql/ADMIN_A3_PROVISIONER_PRIVILEGES.sql
--
-- WHY A SEPARATE ROLE: the runtime role (starfetch_app) must not be able to create accounts or record runs, and no
-- owner credential may sit in a scheduler. This role can do exactly what a provisioning run does and nothing else:
--   • read the eligibility facts — ONLY the columns needed (users: id, role, primaryAccountType, createdAt; no email,
--     no password hash, no KYC payload, no bank data);
--   • INSERT investment accounts, quarantine findings and run records; complete its run (completedAt, summary);
--   • link a portfolio (portfolios.investmentAccountId / authzEvidence only);
--   • append audit events.
-- Every one of those writes is additionally refused by the A3 custody guards unless it carries verifier evidence
-- bound to an OPEN, sealed run (ADMIN_A3_AUTHZ_GUARDS.sql), and by the integrity triggers (PENDING_ACTIVATION v1,
-- eligible owner, one account per owner, frozen findings). It cannot UPDATE or DELETE accounts, bank records,
-- approvals, staff data, holdings or transactions, and it has nothing on admin_authz.
--
-- The role itself is created by the platform team WITH SQL (never the Neon Console/API, which would make it a member
-- of neon_superuser):
--   CREATE ROLE starfetch_account_provisioner LOGIN PASSWORD '<secret store>'
--     NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
--
-- REFUSES TO RUN (no change) when the role is missing, has dangerous attributes, is a member of any role, owns
-- objects, equals the executing user, or the A3 tables are absent. Idempotent and transactional.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?provisioner_role}
\else
  \echo 'A3_PROVISIONER_REFUSED: -v provisioner_role=<role> is required'
  \quit 3
\endif
SELECT set_config('starfetch.provisioner_role', :'provisioner_role', false) \gset sf_discard_
BEGIN;
DO $$
DECLARE
  r text := current_setting('starfetch.provisioner_role');
  bad text;
BEGIN
  IF r IS NULL OR btrim(r) = '' THEN RAISE EXCEPTION 'A3_PROVISIONER_REFUSED: provisioner_role is empty'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
    RAISE EXCEPTION 'A3_PROVISIONER_REFUSED: role % does not exist (the platform team creates it with SQL)', r;
  END IF;
  IF r = current_user OR r = session_user THEN RAISE EXCEPTION 'A3_PROVISIONER_REFUSED: run as the owner role, not as %', r; END IF;
  IF r IN ('starfetch_app', 'starfetch_admin_cli', 'starfetch_admin_auditor', 'starfetch_authz') THEN
    RAISE EXCEPTION 'A3_PROVISIONER_REFUSED: % is an A2 role; the provisioner must be a dedicated role', r;
  END IF;
  SELECT string_agg(a, ', ') INTO bad FROM pg_roles p,
    LATERAL (VALUES (CASE WHEN p.rolsuper THEN 'SUPERUSER' END), (CASE WHEN p.rolbypassrls THEN 'BYPASSRLS' END),
                    (CASE WHEN p.rolcreaterole THEN 'CREATEROLE' END), (CASE WHEN p.rolcreatedb THEN 'CREATEDB' END),
                    (CASE WHEN p.rolreplication THEN 'REPLICATION' END)) v(a)
   WHERE p.rolname = r AND a IS NOT NULL;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A3_PROVISIONER_REFUSED: role % has attributes %', r, bad; END IF;
  WITH RECURSIVE m(roleid) AS (
    SELECT am.roleid FROM pg_auth_members am JOIN pg_roles me ON me.oid = am.member WHERE me.rolname = r
    UNION SELECT am.roleid FROM pg_auth_members am JOIN m ON am.member = m.roleid)
  SELECT string_agg(pg_get_userbyid(roleid), ', ') INTO bad FROM m;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A3_PROVISIONER_REFUSED: role % is a member of % (recreate it with SQL)', r, bad; END IF;
  SELECT string_agg(c.relname, ', ') INTO bad FROM pg_class c WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = r);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A3_PROVISIONER_REFUSED: role % owns relations (%)', r, bad; END IF;
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['investment_accounts', 'investment_account_backfill_runs', 'investment_account_quarantine',
                                                     'portfolios', 'holdings', 'transactions', 'users', 'joint_accounts', 'joint_account_members',
                                                     'corporate_accounts', 'onboarding_applications', 'bank_account_records', 'admin_audit_events']) t
   WHERE to_regclass(format('public.%I', t)) IS NULL OR NOT pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = format('public.%I', t)::regclass), 'USAGE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A3_PROVISIONER_REFUSED: missing (apply the migrations) or not owned by %: %', current_user, bad; END IF;
END
$$;

-- Reset: nothing on any table in public, then exactly the grants below.
DO $$
DECLARE
  r text := current_setting('starfetch.provisioner_role');
  t text;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
  END LOOP;
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', r);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', r);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), r);

  -- Eligibility facts (column-limited, read-only).
  EXECUTE format('GRANT SELECT ("id", "role", "primaryAccountType", "createdAt") ON TABLE public."users" TO %I', r);
  EXECUTE format('GRANT SELECT ("id", "createdAt") ON TABLE public."joint_accounts" TO %I', r);
  EXECUTE format('GRANT SELECT ("id", "jointAccountId", "userId") ON TABLE public."joint_account_members" TO %I', r);
  EXECUTE format('GRANT SELECT ("id", "createdAt") ON TABLE public."corporate_accounts" TO %I', r);
  EXECUTE format('GRANT SELECT ("id", "kind", "status", "ownerCorporateAccountId", "initiatingUserId", "createdAt") ON TABLE public."onboarding_applications" TO %I', r);
  -- Financial totals (counts and per-currency sums only; holdings/transactions are never written).
  EXECUTE format('GRANT SELECT ("id", "portfolioId", "valueMinor", "currency") ON TABLE public."holdings" TO %I', r);
  EXECUTE format('GRANT SELECT ("id", "portfolioId", "amountMinor", "currency") ON TABLE public."transactions" TO %I', r);
  -- Verification report: ACTIVE accounts must have a VERIFIED record (status only; no bank name / last 4).
  EXECUTE format('GRANT SELECT ("id", "investmentAccountId", "status") ON TABLE public."bank_account_records" TO %I', r);
  -- Provisioning writes (each one evidence-guarded and integrity-checked).
  EXECUTE format('GRANT SELECT, UPDATE ("investmentAccountId", "authzEvidence") ON TABLE public."portfolios" TO %I', r);
  EXECUTE format('GRANT SELECT, INSERT ON TABLE public."investment_accounts" TO %I', r);
  EXECUTE format('GRANT SELECT, INSERT ON TABLE public."investment_account_quarantine" TO %I', r);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ("completedAt", "summary") ON TABLE public."investment_account_backfill_runs" TO %I', r);
  EXECUTE format('GRANT SELECT, INSERT ON TABLE public."admin_audit_events" TO %I', r);
END
$$;
COMMIT;

-- Verification (read-only): the effective table/column privileges of the role.
SELECT 'table' AS kind, table_name AS object, string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privileges
  FROM information_schema.table_privileges WHERE grantee = :'provisioner_role' AND table_schema = 'public' GROUP BY table_name
UNION ALL
SELECT 'columns', table_name || '.' || privilege_type, string_agg(column_name, ', ' ORDER BY column_name)
  FROM information_schema.column_privileges WHERE grantee = :'provisioner_role' AND table_schema = 'public'
   AND table_name NOT IN (SELECT table_name FROM information_schema.table_privileges tp
                           WHERE tp.grantee = :'provisioner_role' AND tp.table_schema = 'public' AND tp.privilege_type = column_privileges.privilege_type)
 GROUP BY table_name, privilege_type
 ORDER BY 1, 2;
