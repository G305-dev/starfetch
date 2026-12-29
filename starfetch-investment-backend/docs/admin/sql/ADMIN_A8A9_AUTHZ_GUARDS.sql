-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- Phase A8 / A9 — key-custody guards for document access grants, support writes, export jobs / artifacts / retrievals
-- and typed admin settings.
--
-- WHAT IT DOES
--   Migration 20261221090000 installs FAIL-CLOSED placeholders (`zz_authz_evidence_guard` →
--   public.admin_a8a9_authz_guard_pending) on the nine A8/A9 tables: until this script runs NO role can write them. This
--   script replaces them with SECURITY DEFINER guards owned by the key-custody role (schema admin_authz):
--     * document_access_grants  INSERT VIEW     → verifier evidence + a live MFA-verified session of the grantee;
--                               INSERT DOWNLOAD → evidence + the LIVE DOCUMENT_DOWNLOAD approval being executed now for
--                                                 exactly this download request (target version 0), the grantee = its
--                                                 maker and the document = the approved payload;
--                               UPDATE (redeem) → evidence + a live session of the grantee (expiry / once: integrity trigger);
--     * support_tickets UPDATE, support_messages / support_internal_notes / support_ticket_events INSERT
--                               → evidence + a live session of the acting staff member; an INVESTOR-authored message is
--                                 refused (D-35: no approved intake channel). Ticket INSERT has no runtime grant at all.
--     * report_export_jobs      INSERT → evidence + the LIVE REPORT_EXPORT / AUDIT_EXPORT approval for exactly this job id
--                                        (version 0), maker = requester, checker = approver, parameters = the approved payload;
--                               UPDATE → the export worker role only (session_user, no SET ROLE);
--     * report_export_artifacts INSERT / UPDATE → the export worker role only;
--     * report_export_retrievals INSERT → evidence + a live session of the requester (READY / expiry / ≤ 3: integrity trigger);
--     * admin_setting_versions  INSERT → evidence + the LIVE SETTINGS_<SECTION>_CHANGE approval for exactly the previous
--                                        version, approved by a DIFFERENT staff member holding an ACTIVE SUPER_ADMIN role.
--   The export worker holds NO evidence key and cannot write any evidence-guarded row (ADMIN_A8A9_EXPORT_WORKER_PRIVILEGES.sql).
--
-- HOW TO RUN (owner role; after ADMIN_A7_AUTHZ_GUARDS.sql):
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v app_role=starfetch_app \
--        -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor \
--        -v export_worker_role=starfetch_export_worker -f ADMIN_A8A9_AUTHZ_GUARDS.sql
--   Idempotent. Rollback of this script alone = re-run the migration's placeholder statements (fail closed).
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
\set ON_ERROR_STOP on
\if :{?export_worker_role}
\else
  \echo 'A8A9_AUTHZ_GUARDS_REFUSED: -v export_worker_role=<role> is required'
  \quit 3
\endif
SELECT set_config('starfetch.authz_role', :'authz_role', false),
       set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       set_config('starfetch.auditor_role', :'auditor_role', false),
       set_config('starfetch.export_worker_role', :'export_worker_role', false) \gset sf_discard_
SELECT format('SET LOCAL ROLE %I', :'authz_role') AS sf_set_custody \gset

BEGIN;

-- 0. [owner] Preflight.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  w text := current_setting('starfetch.export_worker_role');
  me text := current_user;
  bad text;
BEGIN
  IF current_user <> session_user THEN RAISE EXCEPTION 'A8A9_AUTHZ_GUARDS_REFUSED: connect as the owner role itself (no SET ROLE)'; END IF;
  IF me IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'), z, w) THEN
    RAISE EXCEPTION 'A8A9_AUTHZ_GUARDS_REFUSED: run as the owner role, not as %', me;
  END IF;
  IF w !~ '^[a-z_][a-z0-9_]{2,62}$' OR w IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'), z) THEN
    RAISE EXCEPTION 'A8A9_AUTHZ_GUARDS_REFUSED: export_worker_role % must be a dedicated role name', w;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'admin_authz'::regnamespace AND proname = 'guard_notification_events') THEN
    RAISE EXCEPTION 'A8A9_AUTHZ_GUARDS_REFUSED: install the A7 guards first (ADMIN_A7_AUTHZ_GUARDS.sql)';
  END IF;
  IF NOT pg_has_role(me, z, 'SET') THEN RAISE EXCEPTION 'A8A9_AUTHZ_GUARDS_REFUSED: % cannot SET ROLE %', me, z; END IF;
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['document_access_grants', 'support_tickets', 'support_messages', 'support_internal_notes',
      'support_ticket_events', 'report_export_jobs', 'report_export_artifacts', 'report_export_retrievals', 'admin_setting_versions']) t
   WHERE to_regclass(format('public.%I', t)) IS NULL
      OR NOT pg_has_role(me, (SELECT relowner FROM pg_class WHERE oid = format('public.%I', t)::regclass), 'USAGE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A8A9_AUTHZ_GUARDS_REFUSED: missing (apply migration 31) or not owned by %: %', me, bad; END IF;
END
$$;

-- 1. [custody] Helpers and guards.
:sf_set_custody;

-- The export worker is recognised by its LOGIN role (session_user; SET ROLE cannot fake it because no other role is a
-- member of the worker role — ADMIN_A8A9_EXPORT_WORKER_PRIVILEGES.sql refuses memberships).
DO $do$
BEGIN
  EXECUTE format($f$CREATE OR REPLACE FUNCTION "admin_authz"."a8a9_is_export_worker"() RETURNS BOOLEAN
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $b$ SELECT session_user = %L::name AND current_setting('role') = 'none' $b$ $f$,
    current_setting('starfetch.export_worker_role'));
END
$do$;

-- The executing approval (APPROVED, executed in this step, no result yet) with its maker, checker and payload.
CREATE OR REPLACE FUNCTION "admin_authz"."a8a9_live_approval"(p_id TEXT, p_action TEXT, p_target_type TEXT, p_target_id TEXT, p_target_version INT)
RETURNS TABLE ("makerStaffId" TEXT, "checkerStaffId" TEXT, "payload" JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r."makerStaffId"::text, r."checkerStaffId"::text, r."payload" FROM public."admin_approval_requests" r
   WHERE p_id IS NOT NULL AND r."id"::text = lower(p_id) AND r."status" = 'APPROVED' AND r."executedAt" IS NOT NULL AND r."executionResult" IS NULL
     AND r."action" = p_action AND r."targetType" = p_target_type AND r."targetId" = p_target_id AND r."targetVersion" = p_target_version
     AND r."makerStaffId" IS NOT NULL AND r."checkerStaffId" IS NOT NULL
     AND (r."makerStaffId" <> r."checkerStaffId"
          OR (r."authorizationMode" = 'SUPER_ADMIN_SINGLE_ACTOR_V1'
              AND r."makerStaffId" = r."checkerStaffId"
              AND public."admin_is_super_admin_single_actor_request"(r."id", r."makerStaffId")))
$$;

-- 1a. document_access_grants
CREATE OR REPLACE FUNCTION "admin_authz"."guard_document_access_grants"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  a RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['documentFamily', 'documentId', 'kind', 'staffId', 'sessionId', 'downloadRequestId', 'approvalRequestId', 'expiresAt', 'urlExpiresAt'],
      ARRAY['expiresAt', 'urlExpiresAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."kind" = 'VIEW' THEN
      IF lower(claim -> 'x' ->> 'session') IS DISTINCT FROM NEW."sessionId"::text OR NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."staffId"::text) THEN
        PERFORM "admin_authz"."a4a5_refuse"('a document VIEW grant needs a live session of the grantee');
      END IF;
    ELSE
      SELECT * INTO a FROM "admin_authz"."a8a9_live_approval"(claim -> 'x' ->> 'approval', 'DOCUMENT_DOWNLOAD', 'document_download_request', NEW."downloadRequestId"::text, 0);
      IF a."makerStaffId" IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(claim -> 'x' ->> 'approval') OR a."makerStaffId" <> NEW."staffId"::text
         OR a."payload" ->> 'documentFamily' IS DISTINCT FROM NEW."documentFamily" OR a."payload" ->> 'documentUuid' IS DISTINCT FROM NEW."documentId"::text THEN
        PERFORM "admin_authz"."a4a5_refuse"('a DOWNLOAD grant only by the live DOCUMENT_DOWNLOAD approval of this request, for its maker and document');
      END IF;
    END IF;
  ELSE
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
      ARRAY['redeemedAt', 'redeemedSessionId', 'urlExpiresAt'], ARRAY['redeemedAt', 'urlExpiresAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF lower(claim -> 'x' ->> 'session') IS DISTINCT FROM NEW."redeemedSessionId"::text OR NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', OLD."staffId"::text) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a download grant is redeemed only by a live session of its grantee');
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- 1b. support_tickets (UPDATE only; no INSERT grant exists for the runtime / CLI roles — D-35)
CREATE OR REPLACE FUNCTION "admin_authz"."guard_support_tickets"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
    ARRAY['status', 'assigneeStaffId', 'escalationLevel', 'version'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', claim -> 'x' ->> 'actor') THEN
    PERFORM "admin_authz"."a4a5_refuse"('a support ticket changes only through a live staff session');
  END IF;
  IF NEW."assigneeStaffId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public."staff_accounts" s WHERE s."id" = NEW."assigneeStaffId" AND s."status"::text = 'ACTIVE') THEN
    PERFORM "admin_authz"."a4a5_refuse"('a support ticket is assigned only to an ACTIVE staff member');
  END IF;
  RETURN NEW;
END;
$$;

-- 1c. append-only staff rows (TG_ARGV[0] = acting staff column; TG_ARGV[1] = claimed columns; TG_ARGV[2] = session column or '')
CREATE OR REPLACE FUNCTION "admin_authz"."guard_a8a9_staff_insert"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  r JSONB := to_jsonb(NEW);
BEGIN
  IF TG_TABLE_NAME = 'support_messages' AND r ->> 'authorKind' IS DISTINCT FROM 'STAFF' THEN
    PERFORM "admin_authz"."a4a5_refuse"('investor support messages need an approved intake channel (D-35 unresolved)');
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', r ->> 'id', r, string_to_array(TG_ARGV[1], ','), ARRAY[]::TEXT[], ARRAY[]::TEXT[], r ->> 'authzEvidence');
  IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', r ->> TG_ARGV[0])
     OR (TG_ARGV[2] <> '' AND lower(claim -> 'x' ->> 'session') IS DISTINCT FROM r ->> TG_ARGV[2]) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('%s rows are written only through a live session of the acting staff member', TG_TABLE_NAME));
  END IF;
  RETURN NEW;
END;
$$;

-- 1d. report_export_jobs
CREATE OR REPLACE FUNCTION "admin_authz"."guard_report_export_jobs"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  a RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NOT "admin_authz"."a8a9_is_export_worker"() THEN
      PERFORM "admin_authz"."a4a5_refuse"('export jobs move only through the export worker role');
    END IF;
    RETURN NEW;
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['kind', 'reportKey', 'parameters', 'requestedByStaffId', 'approvalRequestId', 'approvedByStaffId', 'retentionHours'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  SELECT * INTO a FROM "admin_authz"."a8a9_live_approval"(claim -> 'x' ->> 'approval', CASE NEW."kind" WHEN 'AUDIT' THEN 'AUDIT_EXPORT' ELSE 'REPORT_EXPORT' END,
                                                           'report_export_job', NEW."id"::text, 0);
  IF a."makerStaffId" IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(claim -> 'x' ->> 'approval')
     OR a."makerStaffId" <> NEW."requestedByStaffId"::text OR a."checkerStaffId" <> NEW."approvedByStaffId"::text
     OR a."payload" -> 'parameters' IS DISTINCT FROM NEW."parameters" OR a."payload" ->> 'reportKey' IS DISTINCT FROM NEW."reportKey" THEN
    PERFORM "admin_authz"."a4a5_refuse"('an export job is created only by its live REPORT_EXPORT / AUDIT_EXPORT approval, as approved');
  END IF;
  RETURN NEW;
END;
$$;

-- 1e. report_export_artifacts (worker only)
CREATE OR REPLACE FUNCTION "admin_authz"."guard_report_export_artifacts"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT "admin_authz"."a8a9_is_export_worker"() THEN
    PERFORM "admin_authz"."a4a5_refuse"('export artifacts are written only by the export worker role');
  END IF;
  RETURN NEW;
END;
$$;

-- 1f. admin_setting_versions
CREATE OR REPLACE FUNCTION "admin_authz"."guard_admin_setting_versions"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  a RECORD;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['section', 'versionNo', 'settings', 'approvalRequestId', 'requestedByStaffId', 'approvedByStaffId'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  SELECT * INTO a FROM "admin_authz"."a8a9_live_approval"(claim -> 'x' ->> 'approval', CASE NEW."section" WHEN 'security' THEN 'SETTINGS_SECURITY_CHANGE' ELSE 'SETTINGS_GENERAL_CHANGE' END,
                                                           'admin_settings', NEW."section", NEW."versionNo" - 1);
  IF a."makerStaffId" IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(claim -> 'x' ->> 'approval')
     OR a."makerStaffId" <> NEW."requestedByStaffId"::text OR a."checkerStaffId" <> NEW."approvedByStaffId"::text
     OR a."payload" -> 'settings' IS DISTINCT FROM NEW."settings" THEN
    PERFORM "admin_authz"."a4a5_refuse"('a settings version only by its live SETTINGS_*_CHANGE approval, as approved, for the previous version');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public."staff_role_assignments" g JOIN public."staff_accounts" s ON s."id" = g."staffAccountId"
                  WHERE g."staffAccountId"::text = a."checkerStaffId" AND g."roleKey" = 'SUPER_ADMIN' AND g."status" = 'ACTIVE' AND s."status"::text = 'ACTIVE') THEN
    PERFORM "admin_authz"."a4a5_refuse"('settings changes are approved only by a different ACTIVE Super Admin');
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  fn text;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA "admin_authz" TO %I', session_user);
  FOREACH fn IN ARRAY ARRAY['guard_document_access_grants', 'guard_support_tickets', 'guard_a8a9_staff_insert', 'guard_report_export_jobs',
                            'guard_report_export_artifacts', 'guard_admin_setting_versions'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION "admin_authz".%I() FROM PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz".%I() TO %I', fn, session_user);
  END LOOP;
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a8a9_is_export_worker"() FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a8a9_live_approval"(TEXT, TEXT, TEXT, TEXT, INT) FROM PUBLIC';
END
$$;
RESET ROLE;

-- 2. [owner] The custody role reads the nine guarded A8/A9 tables (read-only; ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql requires
-- SELECT on every protected table). support_messages is also read by the SUPPORT_REPLY branch of guard_notification_events.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['document_access_grants', 'support_tickets', 'support_messages', 'support_internal_notes', 'support_ticket_events',
                           'report_export_jobs', 'report_export_artifacts', 'report_export_retrievals', 'admin_setting_versions'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, z);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', t, z);
  END LOOP;
END
$$;

-- 3. [owner] Install the guards in place of the placeholders.
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "document_access_grants";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "document_access_grants" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_document_access_grants"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "support_tickets";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE UPDATE ON "support_tickets" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_support_tickets"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "support_messages";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "support_messages" FOR EACH ROW
  EXECUTE FUNCTION "admin_authz"."guard_a8a9_staff_insert"('authorStaffId', 'ticketId,authorKind,authorStaffId,body,idempotencyKey,requestHash', '');
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "support_internal_notes";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "support_internal_notes" FOR EACH ROW
  EXECUTE FUNCTION "admin_authz"."guard_a8a9_staff_insert"('authorStaffId', 'ticketId,authorStaffId,body,idempotencyKey,requestHash', '');
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "support_ticket_events";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "support_ticket_events" FOR EACH ROW
  EXECUTE FUNCTION "admin_authz"."guard_a8a9_staff_insert"('actorStaffId', 'ticketId,action,actorStaffId,fromValue,toValue,reason,idempotencyKey,requestHash,ticketVersion', '');
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "report_export_jobs";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "report_export_jobs" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_report_export_jobs"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "report_export_artifacts";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "report_export_artifacts" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_report_export_artifacts"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "report_export_retrievals";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "report_export_retrievals" FOR EACH ROW
  EXECUTE FUNCTION "admin_authz"."guard_a8a9_staff_insert"('staffId', 'jobId,staffId,sessionId', 'sessionId');
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "admin_setting_versions";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "admin_setting_versions" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_admin_setting_versions"();

-- 4. [custody] Withdraw the owner's temporary rights.
:sf_set_custody;
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['guard_document_access_grants', 'guard_support_tickets', 'guard_a8a9_staff_insert', 'guard_report_export_jobs',
                            'guard_report_export_artifacts', 'guard_admin_setting_versions'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION "admin_authz".%I() FROM %I', fn, session_user);
  END LOOP;
  EXECUTE format('REVOKE ALL ON SCHEMA "admin_authz" FROM %I', session_user);
END
$$;
RESET ROLE;

COMMIT;

SELECT c.relname AS "table", p.proname AS guard, p.pronamespace::regnamespace AS schema
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE t.tgname = 'zz_authz_evidence_guard' AND c.relname IN ('document_access_grants', 'support_tickets', 'support_messages', 'support_internal_notes',
       'support_ticket_events', 'report_export_jobs', 'report_export_artifacts', 'report_export_retrievals', 'admin_setting_versions')
 ORDER BY 1;
