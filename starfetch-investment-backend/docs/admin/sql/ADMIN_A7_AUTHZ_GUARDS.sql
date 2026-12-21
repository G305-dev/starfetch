-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- Phase A7 — key-custody guards for notification templates, manual notifications / campaigns, settings, the
-- notification outbox (events → messages → deliveries → attempts) and marketing consent.
--
-- WHAT IT DOES
--   Migration 20261218090000 installs FAIL-CLOSED placeholders (`zz_authz_evidence_guard` →
--   public.admin_a7_authz_guard_pending) on all ten A7 tables: until this script runs NO role can write them. This
--   script replaces them with SECURITY DEFINER guards owned by the key-custody role (schema admin_authz):
--
--   staff-driven rows (templates, template versions, requests, request versions, settings, events) carry verifier
--   evidence (HMAC, fresh, single-use, bound to table / operation / row / claimed columns: admin_authz.accept_evidence).
--   Derived hashes (contentHash, bindingHash, settingsHash) are not claimed: the integrity triggers compute them from the
--   claimed columns, so the evidence already binds every input.
--     * staging writes (template / version / request / request-version drafts, campaign publication, cancellation)
--       additionally need a live MFA-verified session of the named ACTIVE staff member (a4a5_live_staff);
--     * approved writes (template version approval, NOTIFICATION_SEND, CAMPAIGN_APPROVE, NOTIFICATION_SETTINGS_CHANGE)
--       need the LIVE approval being executed in this transaction for exactly that target and version;
--     * notification events need an approval row written in THIS transaction (an approval requested / decided /
--       executed now) or a bank statement imported in this transaction: an event cannot be fabricated from an
--       unrelated or historical approval, and never without the evidence key.
--   outbox rows without an evidence column are bound to their source instead:
--     * an event message is accepted only in the transaction that inserted its event, using the APPROVED active
--       version of the template bound to that event type, recipient of the event's audience kind;
--     * a request message only from the notification worker role, for a DISPATCHING request, with exactly the approved
--       version's template version, content hash and variables, one per recipient (dedupe key bound here); a CAMPAIGN
--       message additionally needs the recipient's latest marketing consent to be GRANTED (D-37: no capture path
--       exists, so no campaign message can be created);
--     * a delivery is inserted only with its message (same transaction), or as an approved retry (NOTIFICATION_RETRY
--       being executed now for exactly the failed delivery);
--     * delivery transitions: the worker role moves dispatch states only (claim / outcome / lease expiry / pre-send
--       suppression or cancellation); the runtime role may only mark an in-app delivery READ or cancel a not-yet-claimed
--       delivery of a CANCELLED request; neither can touch content, recipient, channel or generation;
--     * delivery attempts are written by the worker role only;
--     * marketing consent: only WITHDRAWN events are accepted until D-37 is resolved (GRANTED is refused).
--   The worker role holds NO evidence key and cannot write any evidence-guarded content, approval, financial, staff,
--   custody or audit row (grants: ADMIN_A7_WORKER_PRIVILEGES.sql).
--
-- HOW TO RUN (owner role; after ADMIN_A4A5_AUTHZ_GUARDS.sql):
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v app_role=starfetch_app \
--        -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor \
--        -v worker_role=starfetch_notification_worker -f ADMIN_A7_AUTHZ_GUARDS.sql
--   Idempotent. The worker role need not exist yet (it is only compared by name). Rollback of this script alone =
--   re-run the migration's placeholder statements (fail closed).
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
\set ON_ERROR_STOP on
\if :{?worker_role}
\else
  \echo 'A7_AUTHZ_GUARDS_REFUSED: -v worker_role=<role> is required'
  \quit 3
\endif
SELECT set_config('starfetch.authz_role', :'authz_role', false),
       set_config('starfetch.app_role', :'app_role', false),
       set_config('starfetch.cli_role', :'cli_role', false),
       set_config('starfetch.auditor_role', :'auditor_role', false),
       set_config('starfetch.worker_role', :'worker_role', false) \gset sf_discard_
SELECT format('SET LOCAL ROLE %I', :'authz_role') AS sf_set_custody \gset

BEGIN;

-- 0. [owner] Preflight.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  w text := current_setting('starfetch.worker_role');
  me text := current_user;
  bad text;
BEGIN
  IF current_user <> session_user THEN RAISE EXCEPTION 'A7_AUTHZ_GUARDS_REFUSED: connect as the owner role itself (no SET ROLE)'; END IF;
  IF me IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'), z, w) THEN
    RAISE EXCEPTION 'A7_AUTHZ_GUARDS_REFUSED: run as the owner role, not as %', me;
  END IF;
  IF w !~ '^[a-z_][a-z0-9_]{2,62}$' OR w IN (current_setting('starfetch.app_role'), current_setting('starfetch.cli_role'), current_setting('starfetch.auditor_role'), z) THEN
    RAISE EXCEPTION 'A7_AUTHZ_GUARDS_REFUSED: worker_role % must be a dedicated role name', w;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'admin_authz'::regnamespace AND proname = 'guard_money_flow_verifications') THEN
    RAISE EXCEPTION 'A7_AUTHZ_GUARDS_REFUSED: install the A4/A5 guards first (ADMIN_A4A5_AUTHZ_GUARDS.sql)';
  END IF;
  IF NOT pg_has_role(me, z, 'SET') THEN RAISE EXCEPTION 'A7_AUTHZ_GUARDS_REFUSED: % cannot SET ROLE %', me, z; END IF;
  SELECT string_agg(t, ', ') INTO bad FROM unnest(ARRAY['notification_templates', 'notification_template_versions', 'notification_requests',
      'notification_request_versions', 'notification_settings_versions', 'notification_events', 'notification_messages',
      'notification_deliveries', 'notification_delivery_attempts', 'marketing_consent_events']) t
   WHERE to_regclass(format('public.%I', t)) IS NULL
      OR NOT pg_has_role(me, (SELECT relowner FROM pg_class WHERE oid = format('public.%I', t)::regclass), 'USAGE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A7_AUTHZ_GUARDS_REFUSED: missing (apply migration 29) or not owned by %: %', me, bad; END IF;
END
$$;

-- 1. [custody] Helpers and guards.
:sf_set_custody;

-- The notification worker is recognised by its LOGIN role (session_user; SET ROLE cannot fake it because no other role
-- is a member of the worker role — ADMIN_A7_WORKER_PRIVILEGES.sql refuses memberships).
DO $do$
BEGIN
  EXECUTE format($f$CREATE OR REPLACE FUNCTION "admin_authz"."a7_is_worker"() RETURNS BOOLEAN
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $b$ SELECT session_user = %L::name AND current_setting('role') = 'none' $b$ $f$,
    current_setting('starfetch.worker_role'));
END
$do$;

-- An approval row written (inserted or updated) by the current transaction.
CREATE OR REPLACE FUNCTION "admin_authz"."a7_written_now"(p_xmin XID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_xmin::text = ((pg_current_xact_id()::text::bigint) % 4294967296)::text
$$;

-- 1a. notification_templates
CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_templates"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  cols TEXT[] := ARRAY['templateKey', 'name', 'category', 'audience', 'eventType', 'status', 'activeVersionId', 'version', 'createdByStaffId'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW), cols, ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."eventType" IS NOT NULL OR NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."createdByStaffId"::text) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a notification template is created only by a signed-in, active staff member (system event templates come from the migration)');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing notification template % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), cols, ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  IF NOT EXISTS (SELECT 1 FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['NOTIFICATION_TEMPLATE_APPROVE'], 'notification_template_version', NEW."activeVersionId"::text, NULL))
     OR (to_jsonb(NEW) - ARRAY['activeVersionId', 'version', 'updatedAt', 'authzEvidence']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['activeVersionId', 'version', 'updatedAt', 'authzEvidence']) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('template %s changes its active version only by the approval of that version', OLD."id"));
  END IF;
  RETURN NEW;
END;
$$;

-- 1b. notification_template_versions
CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_template_versions"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  checker TEXT;
  cols TEXT[] := ARRAY['templateId', 'versionNo', 'status', 'channels', 'subject', 'bodyText', 'inAppTitle', 'inAppBody', 'ctaUrl', 'variables',
                       'createdByStaffId', 'approvalRequestId', 'approvedByStaffId', 'approvedAt'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW), cols, ARRAY['approvedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."createdByStaffId"::text) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a template version draft is created only by a signed-in, active staff member');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing template version % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), cols, ARRAY['approvedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  appr := claim -> 'x' ->> 'approval';
  IF OLD."status" = 'DRAFT' THEN
    SELECT l."checkerStaffId" INTO checker FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['NOTIFICATION_TEMPLATE_APPROVE'], 'notification_template_version', NEW."id"::text, NULL) l;
    IF checker IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr) OR NEW."approvedByStaffId"::text IS DISTINCT FROM checker THEN
      PERFORM "admin_authz"."a4a5_refuse"(format('template version %s is approved only by its live NOTIFICATION_TEMPLATE_APPROVE request, recording its checker', OLD."id"));
    END IF;
    RETURN NEW;
  END IF;
  -- APPROVED -> SUPERSEDED: only while another version of the same template is being approved now.
  IF NOT EXISTS (SELECT 1 FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['NOTIFICATION_TEMPLATE_APPROVE'], 'notification_template_version',
                                                                   (SELECT r."targetId" FROM public."admin_approval_requests" r WHERE r."id"::text = lower(appr)), NULL))
     OR NOT EXISTS (SELECT 1 FROM public."notification_template_versions" v JOIN public."admin_approval_requests" r ON r."targetId" = v."id"::text
                     WHERE r."id"::text = lower(appr) AND v."templateId" = OLD."templateId" AND v."id" <> OLD."id") THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('template version %s is superseded only by the approval of a newer version of the same template', OLD."id"));
  END IF;
  RETURN NEW;
END;
$$;

-- 1c. notification_requests (manual notifications + campaigns)
CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_requests"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  appr TEXT;
  act TEXT;
  actor TEXT;
  cols TEXT[] := ARRAY['kind', 'reference', 'name', 'objective', 'status', 'currentVersionId', 'version', 'createdByStaffId', 'approvalRequestId',
                       'approvedVersionId', 'approvedBindingHash', 'approvedAt', 'publishedAt', 'publishedByStaffId', 'scheduledFor',
                       'cancelledAt', 'cancelledByStaffId', 'cancelReason'];
  tsc TEXT[] := ARRAY['approvedAt', 'publishedAt', 'scheduledFor', 'cancelledAt'];
  dispatch_cols TEXT[] := ARRAY['status', 'fanoutCursor', 'fanoutStartedAt', 'fanoutCompletedAt', 'recipientCount', 'fanoutRecipientLimit',
                                'fanoutHoldReason', 'fanoutHeldAt', 'updatedAt'];
  hold_cols TEXT[] := ARRAY['fanoutHoldReason', 'fanoutHeldAt', 'updatedAt'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF (NEW."fanoutCursor", NEW."fanoutStartedAt", NEW."fanoutCompletedAt", NEW."recipientCount", NEW."fanoutRecipientLimit", NEW."fanoutHoldReason", NEW."fanoutHeldAt")
       IS DISTINCT FROM (NULL::uuid, NULL::timestamptz, NULL::timestamptz, NULL::int, NULL::int, NULL::varchar, NULL::timestamptz) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a new notification request carries no dispatch progress');
    END IF;
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW), cols, tsc, ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."createdByStaffId"::text) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a notification request is created only by a signed-in, active staff member');
    END IF;
    RETURN NEW;
  END IF;
  -- Dispatch progress: the worker role, without evidence, dispatch columns only, and only these transitions:
  --   start   SCHEDULED -> DISPATCHING (due, not held): freezes fanoutRecipientLimit, count 0, no cursor;
  --   hold    SCHEDULED|DISPATCHING -> same status, hold reason + time only (a held request is never advanced again);
  --   page    DISPATCHING -> DISPATCHING|COMPLETED: limit unchanged, count and cursor never go back, count <= limit.
  IF "admin_authz"."a7_is_worker"() THEN
    IF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence"
       OR (to_jsonb(NEW) - dispatch_cols) IS DISTINCT FROM (to_jsonb(OLD) - dispatch_cols)
       OR OLD."fanoutHoldReason" IS NOT NULL
       OR NOT (
            (OLD."status" = 'SCHEDULED' AND NEW."status" = 'DISPATCHING' AND (OLD."scheduledFor" IS NULL OR OLD."scheduledFor" <= now())
             AND OLD."fanoutRecipientLimit" IS NULL AND NEW."fanoutRecipientLimit" IS NOT NULL AND NEW."recipientCount" = 0
             AND NEW."fanoutCursor" IS NULL AND NEW."fanoutHoldReason" IS NULL AND NEW."fanoutStartedAt" IS NOT NULL)
         OR (OLD."status" IN ('SCHEDULED', 'DISPATCHING') AND NEW."status" = OLD."status" AND NEW."fanoutHoldReason" IS NOT NULL
             AND (to_jsonb(NEW) - hold_cols) IS NOT DISTINCT FROM (to_jsonb(OLD) - hold_cols))
         OR (OLD."status" = 'DISPATCHING' AND NEW."status" IN ('DISPATCHING', 'COMPLETED') AND NEW."fanoutHoldReason" IS NULL
             AND NEW."fanoutRecipientLimit" IS NOT DISTINCT FROM OLD."fanoutRecipientLimit"
             AND NEW."fanoutStartedAt" IS NOT DISTINCT FROM OLD."fanoutStartedAt"
             AND NEW."recipientCount" >= COALESCE(OLD."recipientCount", 0)
             AND (OLD."fanoutCursor" IS NULL OR (NEW."fanoutCursor" IS NOT NULL AND NEW."fanoutCursor" >= OLD."fanoutCursor"))
             AND (NEW."status" = 'COMPLETED') = (NEW."fanoutCompletedAt" IS NOT NULL))) THEN
      PERFORM "admin_authz"."a4a5_refuse"(format('the notification worker may only advance the bounded dispatch of due, unheld request %s', OLD."id"));
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: changing notification request % needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
  END IF;
  IF (NEW."fanoutCursor", NEW."fanoutStartedAt", NEW."fanoutCompletedAt", NEW."recipientCount", NEW."fanoutRecipientLimit", NEW."fanoutHoldReason", NEW."fanoutHeldAt") IS DISTINCT FROM
     (OLD."fanoutCursor", OLD."fanoutStartedAt", OLD."fanoutCompletedAt", OLD."recipientCount", OLD."fanoutRecipientLimit", OLD."fanoutHoldReason", OLD."fanoutHeldAt") THEN
    PERFORM "admin_authz"."a4a5_refuse"('dispatch progress is written by the notification worker only');
  END IF;
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), cols, tsc, ARRAY[]::TEXT[], NEW."authzEvidence");
  IF claim -> 'x' ? 'session' THEN
    actor := lower(claim -> 'x' ->> 'actor');
    IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', actor) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a notification request is changed only by a signed-in, active staff member');
    END IF;
    IF OLD."status" = 'DRAFT' AND NEW."status" = 'DRAFT' THEN
      IF (to_jsonb(NEW) - ARRAY['name', 'currentVersionId', 'version', 'updatedAt', 'authzEvidence']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['name', 'currentVersionId', 'version', 'updatedAt', 'authzEvidence']) THEN
        PERFORM "admin_authz"."a4a5_refuse"('a draft edit changes the name and current version only');
      END IF;
    ELSIF NEW."status" = 'CANCELLED' THEN
      IF NEW."cancelledByStaffId"::text IS DISTINCT FROM actor
         OR (to_jsonb(NEW) - ARRAY['status', 'cancelledAt', 'cancelledByStaffId', 'cancelReason', 'version', 'updatedAt', 'authzEvidence'])
            IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'cancelledAt', 'cancelledByStaffId', 'cancelReason', 'version', 'updatedAt', 'authzEvidence']) THEN
        PERFORM "admin_authz"."a4a5_refuse"('a cancellation records the cancelling staff member and changes nothing else');
      END IF;
    ELSIF OLD."status" = 'APPROVED' AND NEW."status" = 'SCHEDULED' AND OLD."kind" = 'CAMPAIGN' THEN
      IF NEW."publishedByStaffId"::text IS DISTINCT FROM actor
         OR (to_jsonb(NEW) - ARRAY['status', 'publishedAt', 'publishedByStaffId', 'version', 'updatedAt', 'authzEvidence'])
            IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'publishedAt', 'publishedByStaffId', 'version', 'updatedAt', 'authzEvidence']) THEN
        PERFORM "admin_authz"."a4a5_refuse"('a campaign publication records the publishing staff member and changes nothing else');
      END IF;
    ELSE
      PERFORM "admin_authz"."a4a5_refuse"(format('request %s: %s -> %s needs an approval', OLD."id", OLD."status", NEW."status"));
    END IF;
    RETURN NEW;
  END IF;
  appr := claim -> 'x' ->> 'approval';
  SELECT l."action" INTO act FROM "admin_authz"."a4a5_live_approval"(appr, ARRAY['NOTIFICATION_SEND', 'CAMPAIGN_APPROVE'], 'notification_request', NEW."id"::text, OLD."version") l;
  IF act IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(appr) OR OLD."status" <> 'DRAFT'
     OR (act = 'NOTIFICATION_SEND' AND (OLD."kind" <> 'MANUAL' OR NEW."status" <> 'SCHEDULED'))
     OR (act = 'CAMPAIGN_APPROVE' AND (OLD."kind" <> 'CAMPAIGN' OR NEW."status" <> 'APPROVED'))
     OR (to_jsonb(NEW) - ARRAY['status', 'approvalRequestId', 'approvedVersionId', 'approvedBindingHash', 'approvedAt', 'scheduledFor', 'version', 'updatedAt', 'authzEvidence'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'approvalRequestId', 'approvedVersionId', 'approvedBindingHash', 'approvedAt', 'scheduledFor', 'version', 'updatedAt', 'authzEvidence']) THEN
    PERFORM "admin_authz"."a4a5_refuse"(format('request %s is approved only by its live approval for this request and version', OLD."id"));
  END IF;
  RETURN NEW;
END;
$$;

-- 1d. notification_request_versions
CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_request_versions"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['requestId', 'versionNo', 'templateVersionId', 'contentHash', 'purpose', 'productId', 'variables', 'audience', 'channels', 'scheduledFor', 'createdByStaffId'],
    ARRAY['scheduledFor'], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF NOT "admin_authz"."a4a5_live_staff"(claim -> 'x' ->> 'session', NEW."createdByStaffId"::text) THEN
    PERFORM "admin_authz"."a4a5_refuse"('a request version is created only by a signed-in, active staff member');
  END IF;
  RETURN NEW;
END;
$$;

-- 1e. notification_settings_versions
CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_settings_versions"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  checker TEXT;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['versionNo', 'settings', 'approvalRequestId', 'requestedByStaffId', 'approvedByStaffId'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  SELECT l."checkerStaffId" INTO checker FROM "admin_authz"."a4a5_live_approval"(claim -> 'x' ->> 'approval', ARRAY['NOTIFICATION_SETTINGS_CHANGE'], 'notification_settings', 'global', NULL) l;
  IF checker IS NULL OR NEW."approvalRequestId"::text IS DISTINCT FROM lower(claim -> 'x' ->> 'approval') OR NEW."approvedByStaffId"::text IS DISTINCT FROM checker THEN
    PERFORM "admin_authz"."a4a5_refuse"('notification settings change only by a live NOTIFICATION_SETTINGS_CHANGE approval');
  END IF;
  RETURN NEW;
END;
$$;

-- 1f. notification_events
CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_events"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
  ok BOOLEAN := false;
BEGIN
  claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['eventType', 'sourceType', 'sourceId', 'audience', 'approvalRequestId', 'dedupeKey', 'data', 'recipientCount', 'occurredAt'],
    ARRAY['occurredAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
  IF NEW."approvalRequestId" IS NOT NULL THEN
    SELECT "admin_authz"."a7_written_now"(r.xmin) INTO ok FROM public."admin_approval_requests" r WHERE r."id" = NEW."approvalRequestId";
  ELSIF NEW."sourceType" = 'bank_statement' AND NEW."eventType" = 'RECONCILIATION_EXCEPTIONS' THEN
    SELECT "admin_authz"."a7_written_now"(s.xmin) INTO ok FROM public."bank_statements" s WHERE s."id"::text = NEW."sourceId";
  ELSIF NEW."sourceType" = 'support_message' AND NEW."eventType" = 'SUPPORT_REPLY' AND to_regclass('public.support_messages') IS NOT NULL THEN
    -- Phase A8 (migration 31): a staff reply committed in this transaction. Dynamic so this script still installs before
    -- migration 31; custody SELECT on support_messages is granted by ADMIN_A8A9_AUTHZ_GUARDS.sql (until then: refused).
    EXECUTE 'SELECT "admin_authz"."a7_written_now"(m.xmin) FROM public."support_messages" m WHERE m."id"::text = $1 AND m."authorKind" = ''STAFF'''
      INTO ok USING NEW."sourceId";
  END IF;
  IF ok IS NOT TRUE THEN
    PERFORM "admin_authz"."a4a5_refuse"('a notification event is recorded only in the transaction that committed its source (approval, statement import or staff support reply)');
  END IF;
  RETURN NEW;
END;
$$;

-- 1g. notification_messages (no evidence column: bound to the event of this transaction or to a dispatching request)
-- Audience membership of one recipient under an APPROVED audience rule (same semantics as the server-side resolver
-- a7-audience.ts: role INVESTOR, not deactivated; account rules use the individual owner or the joint members).
CREATE OR REPLACE FUNCTION "admin_authz"."a7_audience_member"(p_audience JSONB, p_user UUID) RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  k TEXT := p_audience ->> 'kind';
BEGIN
  IF p_user IS NULL OR NOT EXISTS (SELECT 1 FROM public."users" u WHERE u."id" = p_user AND u."role"::text = 'INVESTOR')
     OR EXISTS (SELECT 1 FROM public."investor_deactivations" d WHERE d."userId" = p_user) THEN
    RETURN FALSE;
  END IF;
  IF k = 'INVESTORS' THEN
    RETURN COALESCE(p_audience -> 'userIds', '[]'::jsonb) ? p_user::text;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public."investment_accounts" a
      LEFT JOIN public."joint_account_members" m ON a."ownerKind" = 'JOINT' AND m."jointAccountId" = a."ownerJointAccountId"
     WHERE a."ownerKind" IN ('INDIVIDUAL', 'JOINT')
       AND (CASE WHEN a."ownerKind" = 'INDIVIDUAL' THEN a."ownerUserId" ELSE m."userId" END) = p_user
       AND CASE k
             WHEN 'ALL_INVESTORS' THEN a."status"::text = 'ACTIVE'
             WHEN 'ACCOUNT_STATUS' THEN COALESCE(p_audience -> 'statuses', '[]'::jsonb) ? a."status"::text
             WHEN 'ACCOUNTS' THEN COALESCE(p_audience -> 'accountIds', '[]'::jsonb) ? a."id"::text
             ELSE FALSE
           END);
END;
$$;

CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_messages"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ev RECORD;
  rq RECORD;
  rv RECORD;
  consent TEXT;
BEGIN
  IF NEW."eventId" IS NOT NULL THEN
    SELECT * INTO ev FROM public."notification_events" WHERE "id" = NEW."eventId";
    IF ev."id" IS NULL OR ev."insertTxid" <> ((pg_current_xact_id())::text)::bigint OR ev."audience" <> NEW."recipientKind"
       OR NOT EXISTS (SELECT 1 FROM public."notification_templates" t WHERE t."eventType" = ev."eventType" AND t."status" = 'ACTIVE' AND t."activeVersionId" = NEW."templateVersionId")
       OR NEW."dedupeKey" <> ('evt:' || ev."dedupeKey" || ':' || COALESCE(NEW."recipientUserId", NEW."recipientStaffId")::text) THEN
      PERFORM "admin_authz"."a4a5_refuse"('an event message is created only with its event, using the active approved template of that event type');
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO rq FROM public."notification_requests" WHERE "id" = NEW."requestId";
  SELECT * INTO rv FROM public."notification_request_versions" WHERE "id" = NEW."requestVersionId";
  IF NOT "admin_authz"."a7_is_worker"() OR rq."id" IS NULL OR rq."status" <> 'DISPATCHING' OR rq."fanoutHoldReason" IS NOT NULL OR rv."id" IS DISTINCT FROM rq."approvedVersionId"
     OR rv."templateVersionId" <> NEW."templateVersionId" OR rv."contentHash" <> NEW."contentHash" OR rv."variables" <> NEW."variables"
     OR NEW."recipientKind" <> 'INVESTOR' OR NEW."dedupeKey" <> ('req:' || rq."id"::text || ':' || NEW."recipientUserId"::text) THEN
    PERFORM "admin_authz"."a4a5_refuse"('a request message is created only by the notification worker, for a dispatching, unheld request, with its approved content');
  END IF;
  -- Only a recipient inside the APPROVED audience rule (no unapproved recipients, whatever the worker computes).
  IF NOT "admin_authz"."a7_audience_member"(rv."audience", NEW."recipientUserId") THEN
    PERFORM "admin_authz"."a4a5_refuse"('UNAPPROVED_RECIPIENT: the recipient is not in the approved audience of this request');
  END IF;
  IF rq."kind" = 'CAMPAIGN' THEN
    SELECT c."status" INTO consent FROM public."marketing_consent_events" c WHERE c."userId" = NEW."recipientUserId" ORDER BY c."createdAt" DESC, c."id" DESC LIMIT 1;
    IF consent IS DISTINCT FROM 'GRANTED' THEN
      PERFORM "admin_authz"."a4a5_refuse"('MARKETING_CONSENT_REQUIRED: a campaign message needs the recipient''s current GRANTED marketing consent (D-37 unresolved)');
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- 1h. notification_deliveries
CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_deliveries"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  worker_cols TEXT[] := ARRAY['status', 'attemptCount', 'nextAttemptAt', 'leaseToken', 'leaseExpiresAt', 'lastErrorCode', 'emailMessageId',
                              'suppressionReason', 'acceptedAt', 'failedAt', 'cancelledAt', 'updatedAt'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A new delivery is never born mid-flight or finished: no attempt, lease, acceptance or failure.
    IF NEW."attemptCount" <> 0 OR NEW."leaseToken" IS NOT NULL OR NEW."acceptedAt" IS NOT NULL OR NEW."failedAt" IS NOT NULL
       OR NEW."emailMessageId" IS NOT NULL OR NEW."lastErrorCode" IS NOT NULL OR NEW."cancelledAt" IS NOT NULL OR NEW."readAt" IS NOT NULL
       OR NOT ((NEW."channel" = 'EMAIL' AND NEW."status" IN ('QUEUED', 'SUPPRESSED')) OR (NEW."channel" = 'IN_APP' AND NEW."status" IN ('DELIVERED', 'SUPPRESSED'))) THEN
      PERFORM "admin_authz"."a4a5_refuse"('a delivery starts QUEUED / SUPPRESSED (e-mail) or DELIVERED / SUPPRESSED (in-app), with no attempt');
    END IF;
    IF NEW."retryOfDeliveryId" IS NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public."notification_messages" m WHERE m."id" = NEW."messageId" AND m."insertTxid" = ((pg_current_xact_id())::text)::bigint) THEN
        PERFORM "admin_authz"."a4a5_refuse"('a delivery is created only with its message');
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM "admin_authz"."a4a5_live_approval"(NEW."retryApprovalId"::text, ARRAY['NOTIFICATION_RETRY'], 'notification_delivery', NEW."retryOfDeliveryId"::text, NULL))
          OR NEW."status" <> 'QUEUED' THEN
      PERFORM "admin_authz"."a4a5_refuse"('a delivery retry is created only by its live NOTIFICATION_RETRY approval');
    END IF;
    RETURN NEW;
  END IF;
  -- The worker: dispatch fields only, e-mail only, and only these transitions (the lease token itself is fenced by
  -- the worker's own WHERE clause; the guard makes every other shape impossible):
  --   claim    QUEUED|RETRYING (due) -> SENDING: attemptCount + 1, a fresh lease in the future;
  --   renew    SENDING -> SENDING: same lease token, unexpired lease, later expiry, nothing else;
  --   finish   SENDING -> ACCEPTED|RETRYING|FAILED|UNCERTAIN|SUPPRESSED: lease cleared, attemptCount unchanged,
  --            acceptedAt only with ACCEPTED, a retry time only with RETRYING.
  -- Terminal states (ACCEPTED, FAILED, UNCERTAIN, SUPPRESSED, CANCELLED) are never changed by the worker.
  IF "admin_authz"."a7_is_worker"() THEN
    IF (to_jsonb(NEW) - worker_cols) IS DISTINCT FROM (to_jsonb(OLD) - worker_cols) OR OLD."channel" <> 'EMAIL'
       OR NOT (
            (OLD."status" IN ('QUEUED', 'RETRYING') AND NEW."status" = 'SENDING' AND (OLD."nextAttemptAt" IS NULL OR OLD."nextAttemptAt" <= now())
             AND NEW."attemptCount" = OLD."attemptCount" + 1 AND NEW."leaseToken" IS NOT NULL AND NEW."leaseExpiresAt" > now()
             AND NEW."acceptedAt" IS NULL AND NEW."failedAt" IS NULL)
         OR (OLD."status" = 'SENDING' AND NEW."status" = 'SENDING' AND NEW."leaseToken" = OLD."leaseToken" AND OLD."leaseExpiresAt" > now()
             AND NEW."leaseExpiresAt" >= OLD."leaseExpiresAt"
             AND (to_jsonb(NEW) - ARRAY['leaseExpiresAt', 'updatedAt']) IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['leaseExpiresAt', 'updatedAt']))
         OR (OLD."status" = 'SENDING' AND NEW."status" IN ('ACCEPTED', 'RETRYING', 'FAILED', 'UNCERTAIN', 'SUPPRESSED')
             AND NEW."attemptCount" = OLD."attemptCount" AND NEW."leaseToken" IS NULL AND NEW."emailMessageId" IS NOT DISTINCT FROM OLD."emailMessageId"
             AND (NEW."status" = 'ACCEPTED') = (NEW."acceptedAt" IS NOT NULL) AND (NEW."status" = 'RETRYING') = (NEW."nextAttemptAt" IS NOT NULL)
             AND (NEW."status" = 'FAILED') = (NEW."failedAt" IS NOT NULL) AND NEW."cancelledAt" IS NULL)) THEN
      PERFORM "admin_authz"."a4a5_refuse"(format('delivery %s: %s -> %s is not a notification-worker transition', OLD."id", OLD."status", NEW."status"));
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."status" = 'DELIVERED' AND NEW."status" = 'READ'
     AND (to_jsonb(NEW) - ARRAY['status', 'readAt', 'updatedAt']) IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'readAt', 'updatedAt']) THEN
    RETURN NEW;
  END IF;
  IF OLD."status" IN ('QUEUED', 'RETRYING') AND NEW."status" = 'CANCELLED'
     AND (to_jsonb(NEW) - ARRAY['status', 'cancelledAt', 'nextAttemptAt', 'updatedAt']) IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'cancelledAt', 'nextAttemptAt', 'updatedAt'])
     AND EXISTS (SELECT 1 FROM public."notification_messages" m JOIN public."notification_requests" r ON r."id" = m."requestId"
                  WHERE m."id" = OLD."messageId" AND r."status" = 'CANCELLED') THEN
    RETURN NEW;
  END IF;
  PERFORM "admin_authz"."a4a5_refuse"(format('delivery %s: %s -> %s is not a runtime transition', OLD."id", OLD."status", NEW."status"));
  RETURN NULL;
END;
$$;

-- 1i. notification_delivery_attempts (worker only)
CREATE OR REPLACE FUNCTION "admin_authz"."guard_notification_delivery_attempts"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT "admin_authz"."a7_is_worker"() THEN
    PERFORM "admin_authz"."a4a5_refuse"('delivery attempts are recorded by the notification worker only');
  END IF;
  RETURN NEW;
END;
$$;

-- 1j. marketing_consent_events (D-37: withdrawal only)
CREATE OR REPLACE FUNCTION "admin_authz"."guard_marketing_consent_events"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW."status" <> 'WITHDRAWN' THEN
    PERFORM "admin_authz"."a4a5_refuse"('MARKETING_CONSENT_POLICY_UNRESOLVED: only consent withdrawal is recorded until the D-37 consent standard is approved');
  END IF;
  IF NEW."source" = 'UNSUBSCRIBE_LINK' AND NOT EXISTS (SELECT 1 FROM public."notification_messages" m WHERE m."id" = NEW."messageId" AND m."recipientUserId" = NEW."userId") THEN
    PERFORM "admin_authz"."a4a5_refuse"('an unsubscribe is bound to a message addressed to that investor');
  END IF;
  RETURN NEW;
END;
$$;

-- 1k. Read-only operational aggregates for the independent monitor (auditor credential). Counts and ages only — no
-- identifiers, addresses, names, content or error text ever leave this function.
CREATE OR REPLACE FUNCTION "admin_authz"."a7_monitor_stats"()
RETURNS TABLE ("deliveriesDue" BIGINT, "oldestDueSeconds" BIGINT, "sending" BIGINT, "sendingLeaseExpired" BIGINT,
               "failed24h" BIGINT, "uncertain24h" BIGINT, "failedTotal" BIGINT, "uncertainTotal" BIGINT,
               "requestsDispatching" BIGINT, "oldestDispatchingSeconds" BIGINT, "requestsHeld" BIGINT,
               "scheduledOverdue" BIGINT, "oldestOverdueSeconds" BIGINT, "lastAttemptSeconds" BIGINT,
               "openAttemptsOrphaned" BIGINT, "acceptedWithoutAttempt" BIGINT, "messagesWithoutDelivery" BIGINT,
               "completedCountMismatch" BIGINT, "marketingEmailHandedOver" BIGINT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT
    (SELECT count(*) FROM public."notification_deliveries" d WHERE d."channel" = 'EMAIL' AND d."status" IN ('QUEUED', 'RETRYING') AND (d."nextAttemptAt" IS NULL OR d."nextAttemptAt" <= now())),
    (SELECT COALESCE(floor(extract(epoch FROM now() - min(COALESCE(d."nextAttemptAt", d."queuedAt")))), 0)::bigint FROM public."notification_deliveries" d
      WHERE d."channel" = 'EMAIL' AND d."status" IN ('QUEUED', 'RETRYING') AND (d."nextAttemptAt" IS NULL OR d."nextAttemptAt" <= now())),
    (SELECT count(*) FROM public."notification_deliveries" d WHERE d."status" = 'SENDING'),
    (SELECT count(*) FROM public."notification_deliveries" d WHERE d."status" = 'SENDING' AND d."leaseExpiresAt" < now()),
    (SELECT count(*) FROM public."notification_deliveries" d WHERE d."status" = 'FAILED' AND d."updatedAt" > now() - interval '24 hours'),
    (SELECT count(*) FROM public."notification_deliveries" d WHERE d."status" = 'UNCERTAIN' AND d."updatedAt" > now() - interval '24 hours'),
    (SELECT count(*) FROM public."notification_deliveries" d WHERE d."status" = 'FAILED'),
    (SELECT count(*) FROM public."notification_deliveries" d WHERE d."status" = 'UNCERTAIN'),
    (SELECT count(*) FROM public."notification_requests" r WHERE r."status" = 'DISPATCHING' AND r."fanoutHoldReason" IS NULL),
    (SELECT COALESCE(floor(extract(epoch FROM now() - min(r."fanoutStartedAt"))), 0)::bigint FROM public."notification_requests" r WHERE r."status" = 'DISPATCHING' AND r."fanoutHoldReason" IS NULL),
    (SELECT count(*) FROM public."notification_requests" r WHERE r."fanoutHoldReason" IS NOT NULL AND r."status" IN ('SCHEDULED', 'DISPATCHING')),
    (SELECT count(*) FROM public."notification_requests" r WHERE r."status" = 'SCHEDULED' AND r."fanoutHoldReason" IS NULL AND r."kind" = 'MANUAL' AND COALESCE(r."scheduledFor", r."updatedAt") <= now()),
    (SELECT COALESCE(floor(extract(epoch FROM now() - min(COALESCE(r."scheduledFor", r."updatedAt")))), 0)::bigint FROM public."notification_requests" r
      WHERE r."status" = 'SCHEDULED' AND r."fanoutHoldReason" IS NULL AND r."kind" = 'MANUAL' AND COALESCE(r."scheduledFor", r."updatedAt") <= now()),
    (SELECT floor(extract(epoch FROM now() - max(a."startedAt")))::bigint FROM public."notification_delivery_attempts" a),
    (SELECT count(*) FROM public."notification_delivery_attempts" a JOIN public."notification_deliveries" d ON d."id" = a."deliveryId"
      WHERE a."outcome" IS NULL AND (d."status" <> 'SENDING' OR d."leaseToken" IS DISTINCT FROM a."leaseToken")),
    (SELECT count(*) FROM public."notification_deliveries" d WHERE d."status" = 'ACCEPTED'
        AND NOT EXISTS (SELECT 1 FROM public."notification_delivery_attempts" a WHERE a."deliveryId" = d."id" AND a."outcome" = 'ACCEPTED')),
    (SELECT count(*) FROM public."notification_messages" m WHERE NOT EXISTS (SELECT 1 FROM public."notification_deliveries" d WHERE d."messageId" = m."id")),
    (SELECT count(*) FROM public."notification_requests" r WHERE r."status" = 'COMPLETED'
        AND r."recipientCount" IS DISTINCT FROM (SELECT count(*) FROM public."notification_messages" m WHERE m."requestId" = r."id")),
    (SELECT count(*) FROM public."notification_deliveries" d JOIN public."notification_messages" m ON m."id" = d."messageId"
      WHERE m."category" = 'MARKETING' AND d."channel" = 'EMAIL' AND d."status" IN ('SENDING', 'ACCEPTED', 'UNCERTAIN'))
$$;

DO $$
DECLARE
  fn text;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA "admin_authz" TO %I', session_user);
  FOREACH fn IN ARRAY ARRAY['guard_notification_templates', 'guard_notification_template_versions', 'guard_notification_requests',
                            'guard_notification_request_versions', 'guard_notification_settings_versions', 'guard_notification_events',
                            'guard_notification_messages', 'guard_notification_deliveries', 'guard_notification_delivery_attempts',
                            'guard_marketing_consent_events'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION "admin_authz".%I() FROM PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz".%I() TO %I', fn, session_user);
  END LOOP;
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a7_is_worker"() FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a7_written_now"(XID) FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a7_audience_member"(JSONB, UUID) FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON FUNCTION "admin_authz"."a7_monitor_stats"() FROM PUBLIC';
  -- The independent monitor (auditor credential, already granted USAGE on admin_authz by ADMIN_A2_AUTHZ_PRIVILEGES.sql).
  EXECUTE format('GRANT EXECUTE ON FUNCTION "admin_authz"."a7_monitor_stats"() TO %I', current_setting('starfetch.auditor_role'));
END
$$;
RESET ROLE;

-- 2. [owner] The custody role reads the A7 tables its guards consult. Read-only.
DO $$
DECLARE
  z text := current_setting('starfetch.authz_role');
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['notification_templates', 'notification_template_versions', 'notification_requests', 'notification_request_versions',
                           'notification_settings_versions', 'notification_events', 'notification_messages', 'notification_deliveries',
                           'notification_delivery_attempts', 'marketing_consent_events'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, z);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', t, z);
  END LOOP;
  -- Audience membership check (a7_audience_member): column-limited, additive (never revokes earlier custody grants).
  EXECUTE format('GRANT SELECT ("id", "role") ON TABLE public."users" TO %I', z);
  EXECUTE format('GRANT SELECT ("jointAccountId", "userId") ON TABLE public."joint_account_members" TO %I', z);
END
$$;

-- 3. [owner] Replace the placeholders (same events; "zz_" fires after the integrity triggers).
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_templates";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_templates" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_templates"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_template_versions";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_template_versions" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_template_versions"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_requests";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_requests" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_requests"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_request_versions";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "notification_request_versions" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_request_versions"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_settings_versions";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "notification_settings_versions" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_settings_versions"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_events";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "notification_events" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_events"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_messages";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "notification_messages" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_messages"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_deliveries";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_deliveries" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_deliveries"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "notification_delivery_attempts";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_delivery_attempts" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_notification_delivery_attempts"();
DROP TRIGGER IF EXISTS "zz_authz_evidence_guard" ON "marketing_consent_events";
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "marketing_consent_events" FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_marketing_consent_events"();

-- 4. [custody] Withdraw the owner's temporary rights.
:sf_set_custody;
DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['guard_notification_templates', 'guard_notification_template_versions', 'guard_notification_requests',
                            'guard_notification_request_versions', 'guard_notification_settings_versions', 'guard_notification_events',
                            'guard_notification_messages', 'guard_notification_deliveries', 'guard_notification_delivery_attempts',
                            'guard_marketing_consent_events'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION "admin_authz".%I() FROM %I', fn, session_user);
  END LOOP;
  EXECUTE format('REVOKE ALL ON SCHEMA "admin_authz" FROM %I', session_user);
END
$$;
RESET ROLE;

COMMIT;

SELECT c.relname AS "table", p.proname AS guard, p.pronamespace::regnamespace AS schema
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE t.tgname = 'zz_authz_evidence_guard' AND (c.relname LIKE 'notification\_%' OR c.relname = 'marketing_consent_events')
 ORDER BY 1;
