-- =============================================================================
-- Starfetch Admin A2-FAS: roll back ONLY migration 20261210120000_admin_a2_authz_evidence_boundary.
--
--   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v operator="<name>" -v approval_ref="<ticket>" \
--     -v authz_role=starfetch_authz -v ledger_exported_through=<seq> -f docs/admin/sql/ADMIN_A2_AUTHZ_ROLLBACK.sql
--   then: deploy the A2-WS code, and re-apply the A2-WS ADMIN_A2_DB_PRIVILEGES.sql (without the authzEvidence column)
--   as the owner, and run its _VERIFY.sql.
--
-- Run as the OWNER (break-glass / migration credential; never a runtime). One transaction: all or nothing.
--
-- ORDER: this script must run BEFORE ADMIN_A2_ROLLBACK.sql. That script refuses while this migration is the latest one.
--
-- EVIDENCE IS NEVER DESTROYED. Unlike the A2 rollback (which refuses once governance state exists), this rollback
-- removes an ENFORCEMENT layer, not governance state, so it is allowed at any time — but:
--   * it refuses unless -v ledger_exported_through is at least the newest ledger sequence number, i.e. the operator has
--     confirmed that the independent audit destination already holds every ledger entry (see
--     ADMIN_A2_AUTHZ_MONITORING.md §3 for the export job, which is run with the AUDITOR credential);
--   * the ledger, the keys, the legacy-row list and the install record are MOVED (not dropped) into a new schema
--     admin_authz_archive_<UTC timestamp>. The archive SCHEMA is created by, and owned by, the role running this
--     script (the owner); the archived TABLES, the sequence and the append-only trigger function stay owned by the
--     custody role, which keeps USAGE only (its CREATE on the archive schema is revoked at the end). The ledger stays
--     append-only (its trigger moves with it). Being the schema owner, the owner can still DROP the archive with
--     CASCADE — the same owner/superuser residual risk R1 as before; the exported copy is the durable record;
--   * the 9 authzEvidence columns are dropped (every value is a ledger entry: reconcile() proved it before; run it first).
--
-- WHAT YOU LOSE (state it in the change ticket): the database no longer refuses forged session / step-up / approval /
-- role / password / authenticator rows written with the runtime credential. That is exactly the A2-WS posture
-- documented in ADMIN_A2_DB_TRUST_BOUNDARY.md (TB-02/TB-03). Re-introducing the boundary later needs a NEW forward
-- migration (this migration cannot be re-applied on top of the archive without first renaming it — by design).
--
-- Precondition (if any fails, the script refuses and nothing changes):
--   * -v operator (>= 2 chars), -v approval_ref (>= 3 chars), -v authz_role and -v ledger_exported_through are given;
--   * this migration is applied and is the latest applied migration;
--   * the owner can SET ROLE to the custody role (ADMIN_A2_AUTHZ_PRIVILEGES.sql granted that).
-- =============================================================================

\set ON_ERROR_STOP on

\if :{?operator}
\else
  DO $$ BEGIN RAISE EXCEPTION 'refusing rollback: -v operator=<name> is required'; END $$;
\endif
\if :{?approval_ref}
\else
  DO $$ BEGIN RAISE EXCEPTION 'refusing rollback: -v approval_ref=<ticket> is required'; END $$;
\endif
\if :{?authz_role}
\else
  DO $$ BEGIN RAISE EXCEPTION 'refusing rollback: -v authz_role=<custody role> is required'; END $$;
\endif
\if :{?ledger_exported_through}
\else
  DO $$ BEGIN RAISE EXCEPTION 'refusing rollback: -v ledger_exported_through=<last exported ledger seq> is required'; END $$;
\endif

SELECT set_config('starfetch.rollback_operator', :'operator', false),
       set_config('starfetch.rollback_approval_ref', :'approval_ref', false),
       set_config('starfetch.authz_role', :'authz_role', false),
       set_config('starfetch.ledger_exported_through', :'ledger_exported_through', false),
       set_config('starfetch.archive_schema', 'admin_authz_archive_' || to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS'), false)
       \gset sf_discard_

BEGIN;

DO $$
DECLARE
  latest text;
  op  text := btrim(current_setting('starfetch.rollback_operator'));
  ref text := btrim(current_setting('starfetch.rollback_approval_ref'));
  z   text := btrim(current_setting('starfetch.authz_role'));
BEGIN
  IF length(op) < 2 THEN RAISE EXCEPTION 'refusing rollback: -v operator must name the operator (at least 2 characters)'; END IF;
  IF length(ref) < 3 THEN RAISE EXCEPTION 'refusing rollback: -v approval_ref must reference the approved change (at least 3 characters)'; END IF;
  IF current_setting('starfetch.ledger_exported_through') !~ '^[0-9]{1,18}$' THEN
    RAISE EXCEPTION 'refusing rollback: -v ledger_exported_through must be a ledger sequence number';
  END IF;
  SELECT "migration_name" INTO latest FROM "_prisma_migrations"
   WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL ORDER BY "migration_name" DESC LIMIT 1;
  IF latest IS DISTINCT FROM '20261210120000_admin_a2_authz_evidence_boundary' THEN
    RAISE EXCEPTION 'refusing rollback: the A2-FAS migration is not the latest applied migration (latest: %)', coalesce(latest, 'none');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'admin_authz' AND r.rolname = z) THEN
    RAISE EXCEPTION 'refusing rollback: schema admin_authz is not owned by %', z;
  END IF;
  IF NOT pg_has_role(current_user, z, 'SET') THEN
    RAISE EXCEPTION 'refusing rollback: % cannot SET ROLE %', current_user, z;
  END IF;
END $$;

-- Offline operation: no admin writes may interleave.
LOCK TABLE "staff_sessions", "staff_step_up_grants", "admin_approval_requests", "staff_role_assignments", "staff_role_approvals",
           "staff_accounts", "staff_mfa_factors", "staff_password_resets", "staff_auth_challenges" IN ACCESS EXCLUSIVE MODE;

-- The export precondition is checked by the custody role (the owner has no right to read the ledger).
SELECT format('SET LOCAL ROLE %I', current_setting('starfetch.authz_role')) AS sf_set_role \gset
:sf_set_role;
DO $$
DECLARE newest bigint;
BEGIN
  SELECT coalesce(max("seq"), 0) INTO newest FROM "admin_authz"."evidence_ledger";
  IF newest > current_setting('starfetch.ledger_exported_through')::bigint THEN
    RAISE EXCEPTION 'refusing rollback: ledger entries up to % exist but only % are confirmed exported to the independent audit destination',
      newest, current_setting('starfetch.ledger_exported_through');
  END IF;
END $$;
RESET ROLE;

-- 1. Enforcement: the nine guard triggers and the evidence columns (owner owns the tables).
DROP TRIGGER "zz_authz_evidence_guard" ON "staff_sessions";
DROP TRIGGER "zz_authz_evidence_guard" ON "staff_step_up_grants";
DROP TRIGGER "zz_authz_evidence_guard" ON "admin_approval_requests";
DROP TRIGGER "zz_authz_evidence_guard" ON "staff_role_assignments";
DROP TRIGGER "zz_authz_evidence_guard" ON "staff_role_approvals";
DROP TRIGGER "zz_authz_evidence_guard" ON "staff_accounts";
DROP TRIGGER "zz_authz_evidence_guard" ON "staff_mfa_factors";
DROP TRIGGER "zz_authz_evidence_guard" ON "staff_password_resets";
DROP TRIGGER "zz_authz_evidence_guard" ON "staff_auth_challenges";
ALTER TABLE "staff_sessions"          DROP COLUMN "authzEvidence";
ALTER TABLE "staff_step_up_grants"    DROP COLUMN "authzEvidence";
ALTER TABLE "admin_approval_requests" DROP COLUMN "authzEvidence";
ALTER TABLE "staff_role_assignments"  DROP COLUMN "authzEvidence";
ALTER TABLE "staff_role_approvals"    DROP COLUMN "authzEvidence";
ALTER TABLE "staff_accounts"          DROP COLUMN "authzEvidence";
ALTER TABLE "staff_mfa_factors"       DROP COLUMN "authzEvidence";
ALTER TABLE "staff_password_resets"   DROP COLUMN "authzEvidence";
ALTER TABLE "staff_auth_challenges"   DROP COLUMN "authzEvidence";

-- 2. Evidence: archive schema (owner creates it; the custody role moves its own objects into it).
DO $$
DECLARE a text := current_setting('starfetch.archive_schema'); z text := current_setting('starfetch.authz_role');
BEGIN
  EXECUTE format('CREATE SCHEMA %I', a);
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', a);
  EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', a, z);
END $$;
:sf_set_role;
DO $$
DECLARE a text := current_setting('starfetch.archive_schema');
BEGIN
  EXECUTE format('ALTER FUNCTION "admin_authz"."reject_mutation"() SET SCHEMA %I', a);
  EXECUTE format('ALTER TABLE "admin_authz"."evidence_ledger" SET SCHEMA %I', a);
  EXECUTE format('ALTER SEQUENCE "admin_authz"."evidence_ledger_seq" SET SCHEMA %I', a);
  EXECUTE format('ALTER TABLE "admin_authz"."evidence_keys" SET SCHEMA %I', a);
  EXECUTE format('ALTER TABLE "admin_authz"."legacy_rows" SET SCHEMA %I', a);
  EXECUTE format('ALTER TABLE "admin_authz"."boundary_info" SET SCHEMA %I', a);
END $$;
-- What remains in admin_authz is code only (verifier, guards, reconciliation, HMAC primitive).
DROP SCHEMA "admin_authz" CASCADE;
RESET ROLE;
DO $$
DECLARE a text := current_setting('starfetch.archive_schema'); z text := current_setting('starfetch.authz_role'); t text;
BEGIN
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', a, z);
  FOREACH t IN ARRAY ARRAY['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests', 'staff_role_assignments',
                           'staff_role_approvals', 'staff_accounts', 'staff_mfa_factors', 'staff_password_resets',
                           'staff_auth_challenges'] LOOP
    EXECUTE format('REVOKE SELECT ON TABLE public.%I FROM %I', t, z);
  END LOOP;
END $$;

-- 3. Migration history and audit.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261210120000_admin_a2_authz_evidence_boundary';

INSERT INTO "admin_audit_events" ("id", "actorKind", "action", "targetType", "targetId", "outcome", "reasonCode", "details")
SELECT gen_random_uuid(), 'CLI', 'ADMIN_SCHEMA_A2_AUTHZ_ROLLED_BACK', 'schema_migration',
       '20261210120000_admin_a2_authz_evidence_boundary', 'SUCCESS', 'A2-FAS',
       jsonb_build_object(
         'operator', btrim(current_setting('starfetch.rollback_operator')),
         'approvalReference', btrim(current_setting('starfetch.rollback_approval_ref')),
         'archiveSchema', current_setting('starfetch.archive_schema'),
         'ledgerExportedThrough', current_setting('starfetch.ledger_exported_through')::bigint);

COMMIT;

SELECT 'ADMIN_A2_AUTHZ_ROLLED_BACK: evidence archived in schema ' || current_setting('starfetch.archive_schema') AS result;
