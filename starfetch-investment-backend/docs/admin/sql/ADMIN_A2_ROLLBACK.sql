-- =============================================================================
-- Starfetch Admin A2: roll back ONLY the migration 20261202120000_admin_a2_staff_governance (decision A2-16).
--
--   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v operator="<name>" -v approval_ref="<ticket>" \
--     -f docs/admin/sql/ADMIN_A2_ROLLBACK.sql
--   then: deploy the A1-hardened code, and re-apply the A1 grants (ADMIN_A1_DB_PRIVILEGES.sql) as the owner.
--
-- Run as the OWNER. Everything runs in one transaction: either all of it happens or none of it does.
--
-- WHEN THIS IS ALLOWED: only in the window after the migration was applied and BEFORE any A2 governance state exists.
-- The A1 schema cannot represent A2 state: an approval request, a provisioning ticket, a role assignment granted or
-- revoked by an approval, or a recovery authorization that moved past RESTRICTED_PENDING_SECURITY_REVIEW (the A1
-- CHECK constraint only allows that status). Dropping that state would destroy governance evidence, so the script
-- REFUSES and changes nothing once any of it exists. From then on, the only supported path is FORWARD-FIX: correct the
-- code or apply a new migration on top of A2. See ADMIN_A2_UPGRADE_REHEARSAL.md §5.
--
-- Precondition (if it fails, the script refuses and nothing changes):
--   * -v operator (>= 2 characters) and -v approval_ref (>= 3 characters) are given;
--   * the A2 migration is applied and is the latest applied migration, or the latest is the A2-IR correction
--     20261204120000_admin_a2_independent_recovery applied on top of it (rolled back together: it only alters
--     constraints, guard functions and one index of the two A2 tables dropped below);
--   * admin_approval_requests and staff_provisioning_tickets are empty, and every A2 column on A1 tables is NULL.
--
-- What it does:
--   1. drops the A2 tables, triggers, functions, constraints, indexes and columns;
--   2. restores the A1 objects the migration replaced: the staff_recovery_authorizations_restricted_a1 CHECK, the
--      staff_recovery_authorizations_immutable trigger, and the A1 body of staff_accounts_recovery_review_guard
--      (a recovery restriction can never be cleared);
--   3. deletes the _prisma_migrations row(s) (A2 and, if applied, A2-IR), so that `prisma migrate deploy` can re-apply them later;
--   4. appends ADMIN_SCHEMA_A2_ROLLED_BACK to the audit chain (actor CLI, operator and approval reference).
-- Audit events written by A2 code stay in the chain unchanged; the A1 code reads them as opaque history.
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

SELECT set_config('starfetch.rollback_operator', :'operator', false),
       -- (\gset into a throwaway psql variable instead of \g /dev/null: works with psql on Windows, Linux and macOS)
       set_config('starfetch.rollback_approval_ref', :'approval_ref', false) \gset sf_discard_

BEGIN;

-- Checked before anything else (and before the LOCK, which needs the A2 tables to exist).
DO $$
DECLARE latest text; has_a2 boolean;
BEGIN
  SELECT "migration_name" INTO latest FROM "_prisma_migrations"
   WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL ORDER BY "migration_name" DESC LIMIT 1;
  SELECT EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE "migration_name" = '20261202120000_admin_a2_staff_governance'
                  AND "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL) INTO has_a2;
  IF NOT has_a2 OR latest IS NULL
     OR latest NOT IN ('20261202120000_admin_a2_staff_governance', '20261204120000_admin_a2_independent_recovery') THEN
    RAISE EXCEPTION 'refusing rollback: the A2 migration (optionally followed by the A2-IR correction) is not the latest applied migration (latest: %)', coalesce(latest, 'none');
  END IF;
END $$;

-- Offline operation: no admin writes may interleave with the checks and the DDL.
LOCK TABLE "admin_approval_requests", "staff_provisioning_tickets", "staff_accounts", "staff_role_assignments",
           "staff_role_approvals", "staff_recovery_authorizations" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  op  text := btrim(current_setting('starfetch.rollback_operator'));
  ref text := btrim(current_setting('starfetch.rollback_approval_ref'));
  n_req bigint; n_tickets bigint; n_cols bigint; n_auth bigint;
BEGIN
  IF length(op) < 2 THEN
    RAISE EXCEPTION 'refusing rollback: -v operator must name the operator (at least 2 characters)';
  END IF;
  IF length(ref) < 3 THEN
    RAISE EXCEPTION 'refusing rollback: -v approval_ref must reference the approved change (at least 3 characters)';
  END IF;
  SELECT count(*) INTO n_req FROM "admin_approval_requests";
  SELECT count(*) INTO n_tickets FROM "staff_provisioning_tickets";
  SELECT (SELECT count(*) FROM "staff_role_assignments" WHERE "revokedApprovalId" IS NOT NULL)
       + (SELECT count(*) FROM "staff_role_approvals" WHERE "approvalRequestId" IS NOT NULL)
       + (SELECT count(*) FROM "staff_recovery_authorizations"
           WHERE "approvalRequestId" IS NOT NULL OR "approvedAt" IS NOT NULL OR "completedAt" IS NOT NULL) INTO n_cols;
  SELECT count(*) INTO n_auth FROM "staff_recovery_authorizations" WHERE "status" <> 'RESTRICTED_PENDING_SECURITY_REVIEW';
  IF n_req + n_tickets + n_cols + n_auth > 0 THEN
    RAISE EXCEPTION 'refusing rollback: A2 governance state exists (approval requests %, provisioning tickets %, A2 column values %, progressed recovery authorizations %). Rolling back would destroy governance evidence: forward-fix instead (ADMIN_A2_UPGRADE_REHEARSAL.md §5)',
      n_req, n_tickets, n_cols, n_auth;
  END IF;
END $$;

-- 1. A2-only objects ----------------------------------------------------------
DROP INDEX "admin_audit_events_action_occurredAt_idx";

DROP TRIGGER "staff_accounts_offboarded_final" ON "staff_accounts";
DROP FUNCTION "staff_accounts_offboarded_final"();

DROP TRIGGER "staff_role_approvals_a2_guard" ON "staff_role_approvals";
DROP FUNCTION "staff_role_approvals_a2_guard"();
ALTER TABLE "staff_role_approvals" DROP CONSTRAINT "staff_role_approvals_a2_request";
DROP INDEX "staff_role_approvals_approvalRequestId_key";
ALTER TABLE "staff_role_approvals" DROP COLUMN "approvalRequestId";

DROP TRIGGER "staff_role_assignments_origin_guard" ON "staff_role_assignments";
DROP FUNCTION "staff_role_assignments_origin_guard"();
ALTER TABLE "staff_role_assignments" DROP CONSTRAINT "staff_role_assignments_revoked_approval";
ALTER TABLE "staff_role_assignments" DROP COLUMN "revokedApprovalId";

-- 2. Recovery authorizations: back to A1 (immutable, restricted-only) ----------
DROP TRIGGER "staff_recovery_authorizations_guard" ON "staff_recovery_authorizations";
DROP FUNCTION "staff_recovery_authorizations_guard"();
ALTER TABLE "staff_recovery_authorizations"
  DROP CONSTRAINT "staff_recovery_authorizations_progress",
  DROP CONSTRAINT "staff_recovery_authorizations_status",
  DROP CONSTRAINT "staff_recovery_authorizations_approvalRequestId_fkey";
DROP INDEX "staff_recovery_authorizations_approvalRequestId_key";
ALTER TABLE "staff_recovery_authorizations"
  DROP COLUMN "approvalRequestId", DROP COLUMN "approvedAt", DROP COLUMN "completedAt";
ALTER TABLE "staff_recovery_authorizations"
  ADD CONSTRAINT "staff_recovery_authorizations_restricted_a1" CHECK ("status" = 'RESTRICTED_PENDING_SECURITY_REVIEW');
CREATE TRIGGER "staff_recovery_authorizations_immutable" BEFORE UPDATE OR DELETE ON "staff_recovery_authorizations"
  FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();

-- A1 hardening body (20261128120000 §1), verbatim: the restriction can never be cleared or replaced.
CREATE OR REPLACE FUNCTION "staff_accounts_recovery_review_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."recoveryReviewRequiredAt" IS NOT NULL AND (
       NEW."recoveryReviewRequiredAt" IS DISTINCT FROM OLD."recoveryReviewRequiredAt"
    OR NEW."recoveryReviewAuthorizationId" IS DISTINCT FROM OLD."recoveryReviewAuthorizationId") THEN
    RAISE EXCEPTION 'A recovery security review cannot be cleared or replaced in Phase A1 (requires the A2 independent approval)'
      USING ERRCODE = '55000';
  END IF;
  IF NEW."recoveryReviewAuthorizationId" IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD."recoveryReviewAuthorizationId" IS NULL)
     AND NOT EXISTS (SELECT 1 FROM "staff_recovery_authorizations" a
                      WHERE a."id" = NEW."recoveryReviewAuthorizationId" AND a."staffAccountId" = NEW."id") THEN
    RAISE EXCEPTION 'The recovery authorization does not belong to this staff account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- 3. A2 tables (empty, checked above). Dropping a table drops its triggers. ----
DROP TABLE "staff_provisioning_tickets";
DROP FUNCTION "staff_provisioning_tickets_guard"();
DROP TABLE "admin_approval_requests";
DROP FUNCTION "admin_approval_requests_guard"();

-- 4. Migration history and audit ----------------------------------------------
DELETE FROM "_prisma_migrations" WHERE "migration_name" IN ('20261202120000_admin_a2_staff_governance', '20261204120000_admin_a2_independent_recovery');

INSERT INTO "admin_audit_events" ("id", "actorKind", "action", "targetType", "targetId", "outcome", "reasonCode", "details")
SELECT gen_random_uuid(), 'CLI', 'ADMIN_SCHEMA_A2_ROLLED_BACK', 'schema_migration',
       '20261202120000_admin_a2_staff_governance', 'SUCCESS', 'A2-16',
       jsonb_build_object(
         'operator', btrim(current_setting('starfetch.rollback_operator')),
         'approvalReference', btrim(current_setting('starfetch.rollback_approval_ref')));

COMMIT;
