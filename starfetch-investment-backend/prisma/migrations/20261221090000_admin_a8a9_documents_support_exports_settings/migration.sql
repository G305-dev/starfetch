-- Phase A8 / A9 (documents, support, report / audit exports, typed settings). ADDITIVE ONLY: migrations 1–30 are
-- untouched. New tables, three widened approval CHECK whitelists (same pattern as migration 30), one proposed permission
-- key (in no role baseline) and fail-closed custody placeholders. Every
-- vocabulary mirrors src/modules/admin/a8a9/a8a9.constants.ts. Nothing here moves money, sends mail or schedules work.

-- ── 0. Fail-closed custody placeholder (replaced by docs/admin/sql/ADMIN_A8A9_AUTHZ_GUARDS.sql) ─────────────────────
CREATE FUNCTION "admin_a8a9_authz_guard_pending"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AUTHZ_GUARD_NOT_INSTALLED: % writes are refused until the key-custody A8/A9 guards are installed (ADMIN_A8A9_AUTHZ_GUARDS.sql)', TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

-- ── 1. Document access grants (VIEW: ≤ 60 s URL, no approval; DOWNLOAD: approved, ≤ 15 min window, redeemed once) ──
CREATE TABLE "document_access_grants" (
  "id"                 UUID           NOT NULL,
  "documentFamily"     VARCHAR(16)    NOT NULL,
  "documentId"         UUID           NOT NULL,
  "kind"               VARCHAR(8)     NOT NULL,
  "staffId"            UUID           NOT NULL,
  "sessionId"          UUID           NOT NULL,
  "downloadRequestId"  UUID,
  "approvalRequestId"  UUID,
  "issuedAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt"          TIMESTAMPTZ(3) NOT NULL,
  "redeemedAt"         TIMESTAMPTZ(3),
  "redeemedSessionId"  UUID,
  "urlExpiresAt"       TIMESTAMPTZ(3),
  "authzEvidence"      TEXT,
  CONSTRAINT "document_access_grants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "document_access_grants_family" CHECK ("documentFamily" IN ('INDIVIDUAL_KYC', 'VERIFICATION', 'CORPORATE_KYC')),
  CONSTRAINT "document_access_grants_kind" CHECK (
       ("kind" = 'VIEW' AND "downloadRequestId" IS NULL AND "approvalRequestId" IS NULL AND "redeemedAt" IS NULL AND "redeemedSessionId" IS NULL
        AND "urlExpiresAt" = "expiresAt" AND "expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + interval '60 seconds')
    OR ("kind" = 'DOWNLOAD' AND "downloadRequestId" IS NOT NULL AND "approvalRequestId" IS NOT NULL
        AND "expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + interval '15 minutes'
        AND ("redeemedAt" IS NULL) = ("urlExpiresAt" IS NULL) AND ("redeemedAt" IS NULL) = ("redeemedSessionId" IS NULL)
        AND ("redeemedAt" IS NULL OR ("redeemedAt" < "expiresAt" AND "urlExpiresAt" > "redeemedAt" AND "urlExpiresAt" <= "redeemedAt" + interval '60 seconds'))))
);
CREATE UNIQUE INDEX "document_access_grants_downloadRequestId_key" ON "document_access_grants" ("downloadRequestId");
CREATE UNIQUE INDEX "document_access_grants_approvalRequestId_key" ON "document_access_grants" ("approvalRequestId");
CREATE INDEX "document_access_grants_document_idx" ON "document_access_grants" ("documentFamily", "documentId", "issuedAt");
CREATE INDEX "document_access_grants_staff_idx" ON "document_access_grants" ("staffId", "expiresAt");
ALTER TABLE "document_access_grants"
  ADD CONSTRAINT "document_access_grants_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "document_access_grants_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "document_access_grants_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  now_ts TIMESTAMPTZ := clock_timestamp();
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'document access grants are append-only' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."issuedAt" < now_ts - interval '30 seconds' OR NEW."issuedAt" > now_ts + interval '30 seconds' THEN
      RAISE EXCEPTION 'document access grant issuedAt must be the current time' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: only the single redemption of an unexpired DOWNLOAD grant (the database enforces expiry, not the caller).
  IF OLD."kind" <> 'DOWNLOAD' OR OLD."redeemedAt" IS NOT NULL OR NEW."redeemedAt" IS NULL THEN
    RAISE EXCEPTION 'GRANT_NOT_REDEEMABLE: only one redemption of a DOWNLOAD grant is allowed' USING ERRCODE = '42501';
  END IF;
  IF now_ts >= OLD."expiresAt" THEN
    RAISE EXCEPTION 'GRANT_EXPIRED: the download grant expired at %', OLD."expiresAt" USING ERRCODE = '42501';
  END IF;
  IF NEW."redeemedAt" < now_ts - interval '30 seconds' OR NEW."redeemedAt" > now_ts + interval '30 seconds' THEN
    RAISE EXCEPTION 'redeemedAt must be the current time' USING ERRCODE = '23514';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['redeemedAt', 'redeemedSessionId', 'urlExpiresAt', 'authzEvidence'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['redeemedAt', 'redeemedSessionId', 'urlExpiresAt', 'authzEvidence']) THEN
    RAISE EXCEPTION 'document access grant core fields are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "document_access_grants_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "document_access_grants" FOR EACH ROW EXECUTE FUNCTION "document_access_grants_integrity"();
CREATE TRIGGER "document_access_grants_no_truncate" BEFORE TRUNCATE ON "document_access_grants" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 2. Support (tickets are created only by an approved intake channel: D-35 → no runtime INSERT grant) ─────────────
CREATE TABLE "support_tickets" (
  "id"               UUID           NOT NULL,
  "reference"        VARCHAR(12)    NOT NULL,
  "investorUserId"   UUID           NOT NULL,
  "subject"          VARCHAR(160)   NOT NULL,
  "status"           VARCHAR(20)    NOT NULL DEFAULT 'OPEN',
  "assigneeStaffId"  UUID,
  "escalationLevel"  VARCHAR(12),
  "intakeChannel"    VARCHAR(16)    NOT NULL,
  "version"          INTEGER        NOT NULL DEFAULT 1,
  "createdAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastMessageAt"    TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"    TEXT,
  CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_tickets_reference" CHECK ("reference" ~ '^SUP-[0-9A-Z]{8}$'),
  CONSTRAINT "support_tickets_status" CHECK ("status" IN ('OPEN', 'AWAITING_INVESTOR', 'ESCALATED', 'RESOLVED', 'CLOSED')),
  CONSTRAINT "support_tickets_escalation" CHECK ("escalationLevel" IS NULL OR "escalationLevel" IN ('TIER_2', 'COMPLIANCE')),
  CONSTRAINT "support_tickets_intake" CHECK ("intakeChannel" IN ('MANUAL')),
  CONSTRAINT "support_tickets_subject" CHECK (length(btrim("subject")) >= 3),
  CONSTRAINT "support_tickets_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "support_tickets_reference_key" ON "support_tickets" ("reference");
CREATE INDEX "support_tickets_status_idx" ON "support_tickets" ("status", "lastMessageAt");
CREATE INDEX "support_tickets_assignee_idx" ON "support_tickets" ("assigneeStaffId", "lastMessageAt");
ALTER TABLE "support_tickets"
  ADD CONSTRAINT "support_tickets_investorUserId_fkey" FOREIGN KEY ("investorUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "support_tickets_assigneeStaffId_fkey" FOREIGN KEY ("assigneeStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "support_tickets_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'support tickets are never deleted' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."version" <> 1 OR NEW."status" <> 'OPEN' OR NEW."assigneeStaffId" IS NOT NULL OR NEW."escalationLevel" IS NOT NULL THEN
      RAISE EXCEPTION 'a support ticket starts OPEN, unassigned, unescalated, version 1' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."reference" <> OLD."reference" OR NEW."investorUserId" <> OLD."investorUserId" OR NEW."subject" <> OLD."subject"
     OR NEW."intakeChannel" <> OLD."intakeChannel" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'support ticket identity fields are immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN RAISE EXCEPTION 'support ticket version must increase by one' USING ERRCODE = '23514'; END IF;
  IF OLD."status" = 'CLOSED' THEN RAISE EXCEPTION 'TICKET_CLOSED: a closed ticket is final' USING ERRCODE = '42501'; END IF;
  IF OLD."escalationLevel" = 'COMPLIANCE' AND NEW."escalationLevel" IS DISTINCT FROM 'COMPLIANCE'
     OR OLD."escalationLevel" = 'TIER_2' AND NEW."escalationLevel" IS NULL THEN
    RAISE EXCEPTION 'escalation never goes down' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "support_tickets_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "support_tickets" FOR EACH ROW EXECUTE FUNCTION "support_tickets_integrity"();
CREATE TRIGGER "support_tickets_no_truncate" BEFORE TRUNCATE ON "support_tickets" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE TABLE "support_messages" (
  "id"              UUID           NOT NULL,
  "ticketId"        UUID           NOT NULL,
  "authorKind"      VARCHAR(8)     NOT NULL,
  "authorStaffId"   UUID,
  "body"            VARCHAR(4000)  NOT NULL,
  "idempotencyKey"  VARCHAR(64),
  "requestHash"     CHAR(64),
  "createdAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"   TEXT,
  CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_messages_author" CHECK (("authorKind" = 'STAFF' AND "authorStaffId" IS NOT NULL AND "idempotencyKey" IS NOT NULL AND "requestHash" IS NOT NULL)
                                              OR ("authorKind" = 'INVESTOR' AND "authorStaffId" IS NULL)),
  CONSTRAINT "support_messages_body" CHECK (length(btrim("body")) >= 1)
);
CREATE UNIQUE INDEX "support_messages_idem_key" ON "support_messages" ("authorStaffId", "idempotencyKey");
CREATE INDEX "support_messages_ticket_idx" ON "support_messages" ("ticketId", "createdAt");
ALTER TABLE "support_messages"
  ADD CONSTRAINT "support_messages_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "support_messages_authorStaffId_fkey" FOREIGN KEY ("authorStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TRIGGER "support_messages_append_only" BEFORE UPDATE OR DELETE ON "support_messages" FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "support_messages_no_truncate" BEFORE TRUNCATE ON "support_messages" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- Internal notes: a SEPARATE table (never joined into the investor-visible conversation).
CREATE TABLE "support_internal_notes" (
  "id"              UUID           NOT NULL,
  "ticketId"        UUID           NOT NULL,
  "authorStaffId"   UUID           NOT NULL,
  "body"            VARCHAR(4000)  NOT NULL,
  "idempotencyKey"  VARCHAR(64)    NOT NULL,
  "requestHash"     CHAR(64)       NOT NULL,
  "createdAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"   TEXT,
  CONSTRAINT "support_internal_notes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_internal_notes_body" CHECK (length(btrim("body")) >= 1)
);
CREATE UNIQUE INDEX "support_internal_notes_idem_key" ON "support_internal_notes" ("authorStaffId", "idempotencyKey");
CREATE INDEX "support_internal_notes_ticket_idx" ON "support_internal_notes" ("ticketId", "createdAt");
ALTER TABLE "support_internal_notes"
  ADD CONSTRAINT "support_internal_notes_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "support_internal_notes_authorStaffId_fkey" FOREIGN KEY ("authorStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TRIGGER "support_internal_notes_append_only" BEFORE UPDATE OR DELETE ON "support_internal_notes" FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "support_internal_notes_no_truncate" BEFORE TRUNCATE ON "support_internal_notes" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE TABLE "support_ticket_events" (
  "id"              UUID           NOT NULL,
  "ticketId"        UUID           NOT NULL,
  "action"          VARCHAR(16)    NOT NULL,
  "actorStaffId"    UUID           NOT NULL,
  "fromValue"       VARCHAR(40),
  "toValue"         VARCHAR(40),
  "reason"          VARCHAR(2000),
  "idempotencyKey"  VARCHAR(64),
  "requestHash"     CHAR(64),
  "ticketVersion"   INTEGER        NOT NULL,
  "createdAt"       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"   TEXT,
  CONSTRAINT "support_ticket_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_ticket_events_action" CHECK ("action" IN ('RESPONDED', 'ASSIGNED', 'UNASSIGNED', 'ESCALATED', 'NOTE_ADDED')),
  CONSTRAINT "support_ticket_events_idem" CHECK (("idempotencyKey" IS NULL) = ("requestHash" IS NULL))
);
CREATE UNIQUE INDEX "support_ticket_events_idem_key" ON "support_ticket_events" ("actorStaffId", "idempotencyKey");
CREATE UNIQUE INDEX "support_ticket_events_version_key" ON "support_ticket_events" ("ticketId", "ticketVersion", "action");
CREATE INDEX "support_ticket_events_ticket_idx" ON "support_ticket_events" ("ticketId", "createdAt");
ALTER TABLE "support_ticket_events"
  ADD CONSTRAINT "support_ticket_events_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "support_ticket_events_actorStaffId_fkey" FOREIGN KEY ("actorStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TRIGGER "support_ticket_events_append_only" BEFORE UPDATE OR DELETE ON "support_ticket_events" FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "support_ticket_events_no_truncate" BEFORE TRUNCATE ON "support_ticket_events" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 3. Export jobs (created only by the approving transaction; moved only by the export worker role) ───────────────
CREATE TABLE "report_export_jobs" (
  "id"                  UUID           NOT NULL,
  "kind"                VARCHAR(8)     NOT NULL,
  "reportKey"           VARCHAR(40),
  "parameters"          JSONB          NOT NULL,
  "requestedByStaffId"  UUID           NOT NULL,
  "approvalRequestId"   UUID           NOT NULL,
  "approvedByStaffId"   UUID           NOT NULL,
  "status"              VARCHAR(8)     NOT NULL DEFAULT 'QUEUED',
  "attempts"            SMALLINT       NOT NULL DEFAULT 0,
  "leaseOwner"          VARCHAR(80),
  "leaseUntil"          TIMESTAMPTZ(3),
  "rowCount"            INTEGER,
  "byteCount"           INTEGER,
  "contentSha256"       CHAR(64),
  "failureCode"         VARCHAR(24),
  "retentionHours"      SMALLINT       NOT NULL,
  "createdAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "startedAt"           TIMESTAMPTZ(3),
  "completedAt"         TIMESTAMPTZ(3),
  "expiresAt"           TIMESTAMPTZ(3),
  "version"             INTEGER        NOT NULL DEFAULT 1,
  "authzEvidence"       TEXT,
  CONSTRAINT "report_export_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "report_export_jobs_kind" CHECK (("kind" = 'AUDIT' AND "reportKey" IS NULL)
     OR ("kind" = 'REPORT' AND "reportKey" IN ('STAFF_DIRECTORY', 'APPROVAL_REQUESTS', 'INVESTMENT_ACCOUNT_REGISTER', 'NOTIFICATION_DELIVERY_SUMMARY'))),
  CONSTRAINT "report_export_jobs_status" CHECK ("status" IN ('QUEUED', 'RUNNING', 'READY', 'FAILED', 'EXPIRED')),
  CONSTRAINT "report_export_jobs_parameters" CHECK (jsonb_typeof("parameters") = 'object'),
  CONSTRAINT "report_export_jobs_attempts" CHECK ("attempts" BETWEEN 0 AND 3),
  CONSTRAINT "report_export_jobs_retention" CHECK ("retentionHours" BETWEEN 1 AND 72),
  CONSTRAINT "report_export_jobs_bounds" CHECK (("rowCount" IS NULL OR "rowCount" BETWEEN 0 AND 50000) AND ("byteCount" IS NULL OR "byteCount" BETWEEN 0 AND 5242880)),
  CONSTRAINT "report_export_jobs_failure" CHECK ("failureCode" IS NULL OR "failureCode" IN ('SOURCE_QUERY_FAILED', 'ROW_LIMIT_EXCEEDED', 'SIZE_LIMIT_EXCEEDED', 'ATTEMPTS_EXHAUSTED')),
  CONSTRAINT "report_export_jobs_shape" CHECK (
       ("status" = 'QUEUED' AND "leaseOwner" IS NULL AND "leaseUntil" IS NULL AND "completedAt" IS NULL AND "contentSha256" IS NULL AND "failureCode" IS NULL)
    OR ("status" = 'RUNNING' AND "leaseOwner" IS NOT NULL AND "leaseUntil" IS NOT NULL AND "startedAt" IS NOT NULL AND "completedAt" IS NULL AND "attempts" >= 1)
    OR ("status" = 'READY' AND "leaseOwner" IS NULL AND "completedAt" IS NOT NULL AND "expiresAt" = "completedAt" + make_interval(hours => "retentionHours")
        AND "contentSha256" IS NOT NULL AND "rowCount" IS NOT NULL AND "byteCount" IS NOT NULL AND "failureCode" IS NULL)
    OR ("status" = 'FAILED' AND "leaseOwner" IS NULL AND "completedAt" IS NOT NULL AND "failureCode" IS NOT NULL AND "contentSha256" IS NULL)
    OR ("status" = 'EXPIRED' AND "leaseOwner" IS NULL AND "completedAt" IS NOT NULL AND "expiresAt" IS NOT NULL))
);
CREATE UNIQUE INDEX "report_export_jobs_approvalRequestId_key" ON "report_export_jobs" ("approvalRequestId");
CREATE INDEX "report_export_jobs_queue_idx" ON "report_export_jobs" ("status", "createdAt");
CREATE INDEX "report_export_jobs_requester_idx" ON "report_export_jobs" ("requestedByStaffId", "createdAt");
ALTER TABLE "report_export_jobs"
  ADD CONSTRAINT "report_export_jobs_requestedByStaffId_fkey" FOREIGN KEY ("requestedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "report_export_jobs_approvedByStaffId_fkey" FOREIGN KEY ("approvedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "report_export_jobs_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "report_export_jobs_independent" CHECK ("approvedByStaffId" <> "requestedByStaffId");
CREATE FUNCTION "report_export_jobs_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  now_ts TIMESTAMPTZ := clock_timestamp();
  ok BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'export jobs are never deleted' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'QUEUED' OR NEW."attempts" <> 0 OR NEW."version" <> 1 OR NEW."startedAt" IS NOT NULL OR NEW."expiresAt" IS NOT NULL OR NEW."rowCount" IS NOT NULL THEN
      RAISE EXCEPTION 'an export job starts QUEUED, attempt 0, version 1' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'attempts', 'leaseOwner', 'leaseUntil', 'rowCount', 'byteCount', 'contentSha256', 'failureCode', 'startedAt', 'completedAt', 'expiresAt', 'version'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'attempts', 'leaseOwner', 'leaseUntil', 'rowCount', 'byteCount', 'contentSha256', 'failureCode', 'startedAt', 'completedAt', 'expiresAt', 'version']) THEN
    RAISE EXCEPTION 'export job request fields are immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN RAISE EXCEPTION 'export job version must increase by one' USING ERRCODE = '23514'; END IF;
  ok := CASE
    WHEN OLD."status" = 'QUEUED' AND NEW."status" = 'RUNNING' THEN NEW."attempts" = OLD."attempts" + 1
    -- reclaim of an expired lease (the previous worker died): counts as a new attempt
    WHEN OLD."status" = 'RUNNING' AND NEW."status" = 'RUNNING' THEN OLD."leaseUntil" < now_ts AND NEW."attempts" = OLD."attempts" + 1
    WHEN OLD."status" = 'RUNNING' AND NEW."status" = 'QUEUED' THEN NEW."attempts" = OLD."attempts" AND OLD."attempts" < 3
    WHEN OLD."status" = 'RUNNING' AND NEW."status" IN ('READY', 'FAILED') THEN NEW."attempts" = OLD."attempts"
    WHEN OLD."status" = 'READY' AND NEW."status" = 'EXPIRED' THEN now_ts >= OLD."expiresAt" AND NEW."attempts" = OLD."attempts"
    -- a READY job whose artifact disappeared can never be retrieved again; QUEUED jobs past the retention window expire unrun
    WHEN OLD."status" = 'QUEUED' AND NEW."status" = 'EXPIRED' THEN now_ts >= OLD."createdAt" + make_interval(hours => OLD."retentionHours")
    ELSE false END;
  IF NOT ok THEN
    RAISE EXCEPTION 'export job transition % → % refused', OLD."status", NEW."status" USING ERRCODE = '42501';
  END IF;
  IF NEW."status" IN ('READY', 'FAILED') AND (NEW."completedAt" < now_ts - interval '30 seconds' OR NEW."completedAt" > now_ts + interval '30 seconds') THEN
    RAISE EXCEPTION 'completedAt must be the current time' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'READY' AND NOT EXISTS (SELECT 1 FROM "report_export_artifacts" a WHERE a."jobId" = NEW."id" AND a."contentSha256" = NEW."contentSha256"
                                                AND a."byteCount" = NEW."byteCount" AND a."content" IS NOT NULL) THEN
    RAISE EXCEPTION 'a READY export needs its stored artifact with the same digest' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE "report_export_artifacts" (
  "jobId"          UUID           NOT NULL,
  "content"        BYTEA,
  "contentSha256"  CHAR(64)       NOT NULL,
  "byteCount"      INTEGER        NOT NULL,
  "createdAt"      TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "purgedAt"       TIMESTAMPTZ(3),
  CONSTRAINT "report_export_artifacts_pkey" PRIMARY KEY ("jobId"),
  CONSTRAINT "report_export_artifacts_size" CHECK ("byteCount" BETWEEN 0 AND 5242880),
  CONSTRAINT "report_export_artifacts_purge" CHECK (("content" IS NULL) = ("purgedAt" IS NOT NULL)),
  CONSTRAINT "report_export_artifacts_digest" CHECK ("content" IS NULL OR (octet_length("content") = "byteCount" AND encode(sha256("content"), 'hex') = "contentSha256"))
);
ALTER TABLE "report_export_artifacts"
  ADD CONSTRAINT "report_export_artifacts_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "report_export_jobs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "report_export_artifacts_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'export artifacts are purged, never deleted' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM "report_export_jobs" j WHERE j."id" = NEW."jobId" AND j."status" = 'RUNNING') OR NEW."content" IS NULL THEN
      RAISE EXCEPTION 'an export artifact is stored only for a RUNNING job' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."content" IS NULL OR NEW."content" IS NOT NULL OR NEW."contentSha256" <> OLD."contentSha256" OR NEW."byteCount" <> OLD."byteCount"
     OR NEW."createdAt" <> OLD."createdAt" OR NEW."jobId" <> OLD."jobId" THEN
    RAISE EXCEPTION 'an export artifact can only be purged (content → NULL) once' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "report_export_jobs" j WHERE j."id" = OLD."jobId" AND j."status" IN ('EXPIRED', 'FAILED')) THEN
    RAISE EXCEPTION 'an export artifact is purged only after its job expired' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "report_export_artifacts_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "report_export_artifacts" FOR EACH ROW EXECUTE FUNCTION "report_export_artifacts_integrity"();
CREATE TRIGGER "report_export_artifacts_no_truncate" BEFORE TRUNCATE ON "report_export_artifacts" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "report_export_jobs_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "report_export_jobs" FOR EACH ROW EXECUTE FUNCTION "report_export_jobs_integrity"();
CREATE TRIGGER "report_export_jobs_no_truncate" BEFORE TRUNCATE ON "report_export_jobs" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE TABLE "report_export_retrievals" (
  "id"             UUID           NOT NULL,
  "jobId"          UUID           NOT NULL,
  "staffId"        UUID           NOT NULL,
  "sessionId"      UUID           NOT NULL,
  "createdAt"      TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"  TEXT,
  CONSTRAINT "report_export_retrievals_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "report_export_retrievals_job_idx" ON "report_export_retrievals" ("jobId", "createdAt");
ALTER TABLE "report_export_retrievals"
  ADD CONSTRAINT "report_export_retrievals_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "report_export_jobs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "report_export_retrievals_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "report_export_retrievals_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  j RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'export retrievals are append-only' USING ERRCODE = '42501'; END IF;
  -- Serialize retrievals of one export (the runtime role holds no UPDATE on jobs, so no row lock is available to it);
  -- the same transaction-scoped advisory key is taken by the runtime before it counts.
  PERFORM pg_advisory_xact_lock(hashtextextended('a8-retrieval:' || NEW."jobId"::text, 0));
  SELECT * INTO j FROM "report_export_jobs" WHERE "id" = NEW."jobId";
  IF j."id" IS NULL OR j."status" <> 'READY' OR clock_timestamp() >= j."expiresAt" THEN
    RAISE EXCEPTION 'EXPORT_NOT_RETRIEVABLE: the export is not READY or has expired' USING ERRCODE = '42501';
  END IF;
  IF NEW."staffId" <> j."requestedByStaffId" THEN
    RAISE EXCEPTION 'EXPORT_NOT_RETRIEVABLE: only the requester retrieves an export' USING ERRCODE = '42501';
  END IF;
  IF (SELECT count(*) FROM "report_export_retrievals" r WHERE r."jobId" = NEW."jobId") >= 3 THEN
    RAISE EXCEPTION 'RETRIEVALS_EXHAUSTED: at most 3 retrievals per export' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "report_export_retrievals_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "report_export_retrievals" FOR EACH ROW EXECUTE FUNCTION "report_export_retrievals_integrity"();
CREATE TRIGGER "report_export_retrievals_no_truncate" BEFORE TRUNCATE ON "report_export_retrievals" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 4. Typed, versioned admin settings (append-only; floors enforced here AND in code) ─────────────────────────────
-- Typed settings shape: exact keys, schemaVersion 1, integer bounds (the code floors; never weaker).
CREATE FUNCTION "admin_setting_shape_ok"(p_section TEXT, p_settings JSONB) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE((
       (p_section = 'general' AND jsonb_typeof(p_settings) = 'object'
        AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_settings) k) = ARRAY['auditExportMaxRangeDays', 'downloadWindowMinutes', 'exportRetentionHours', 'schemaVersion']
        AND p_settings -> 'schemaVersion' = '1'::jsonb
        AND jsonb_typeof(p_settings -> 'downloadWindowMinutes') = 'number' AND (p_settings ->> 'downloadWindowMinutes') ~ '^[0-9]+$' AND (p_settings ->> 'downloadWindowMinutes')::int BETWEEN 1 AND 15
        AND jsonb_typeof(p_settings -> 'exportRetentionHours') = 'number' AND (p_settings ->> 'exportRetentionHours') ~ '^[0-9]+$' AND (p_settings ->> 'exportRetentionHours')::int BETWEEN 1 AND 72
        AND jsonb_typeof(p_settings -> 'auditExportMaxRangeDays') = 'number' AND (p_settings ->> 'auditExportMaxRangeDays') ~ '^[0-9]+$' AND (p_settings ->> 'auditExportMaxRangeDays')::int BETWEEN 1 AND 31)
    OR (p_section = 'security' AND jsonb_typeof(p_settings) = 'object'
        AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_settings) k) = ARRAY['absoluteTimeoutHours', 'idleTimeoutMinutes', 'schemaVersion']
        AND p_settings -> 'schemaVersion' = '1'::jsonb
        AND jsonb_typeof(p_settings -> 'idleTimeoutMinutes') = 'number' AND (p_settings ->> 'idleTimeoutMinutes') ~ '^[0-9]+$' AND (p_settings ->> 'idleTimeoutMinutes')::int BETWEEN 5 AND 15
        AND jsonb_typeof(p_settings -> 'absoluteTimeoutHours') = 'number' AND (p_settings ->> 'absoluteTimeoutHours') ~ '^[0-9]+$' AND (p_settings ->> 'absoluteTimeoutHours')::int BETWEEN 1 AND 8)), false)
$$;
CREATE TABLE "admin_setting_versions" (
  "id"                  UUID           NOT NULL,
  "section"             VARCHAR(16)    NOT NULL,
  "versionNo"           INTEGER        NOT NULL,
  "settings"            JSONB          NOT NULL,
  "approvalRequestId"   UUID           NOT NULL,
  "requestedByStaffId"  UUID           NOT NULL,
  "approvedByStaffId"   UUID           NOT NULL,
  "createdAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"       TEXT,
  CONSTRAINT "admin_setting_versions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "admin_setting_versions_section" CHECK ("section" IN ('general', 'security')),
  CONSTRAINT "admin_setting_versions_version" CHECK ("versionNo" >= 1),
  CONSTRAINT "admin_setting_versions_independent" CHECK ("approvedByStaffId" <> "requestedByStaffId"),
  CONSTRAINT "admin_setting_versions_shape" CHECK ("admin_setting_shape_ok"("section", "settings"))
);
CREATE UNIQUE INDEX "admin_setting_versions_section_version_key" ON "admin_setting_versions" ("section", "versionNo");
CREATE UNIQUE INDEX "admin_setting_versions_approvalRequestId_key" ON "admin_setting_versions" ("approvalRequestId");
ALTER TABLE "admin_setting_versions"
  ADD CONSTRAINT "admin_setting_versions_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "admin_setting_versions_requestedByStaffId_fkey" FOREIGN KEY ("requestedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "admin_setting_versions_approvedByStaffId_fkey" FOREIGN KEY ("approvedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "admin_setting_versions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'admin settings versions are append-only' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('a9-admin-settings:' || NEW."section", 0));
  IF NEW."versionNo" <> COALESCE((SELECT max(v."versionNo") FROM "admin_setting_versions" v WHERE v."section" = NEW."section"), 0) + 1 THEN
    RAISE EXCEPTION 'admin settings version must be the next number' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "admin_setting_versions_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "admin_setting_versions" FOR EACH ROW EXECUTE FUNCTION "admin_setting_versions_integrity"();
CREATE TRIGGER "admin_setting_versions_no_truncate" BEFORE TRUNCATE ON "admin_setting_versions" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 5. Approval engine: five A8/A9 actions (same table, same guards, wider whitelists; m30 text + the new branches) ─
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_action";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_action" CHECK ("action" IN (
  'STAFF_INVITE', 'STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
  'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE', 'ROLE_DEFINITION_CHANGE',
  'INVESTOR_DEACTIVATE', 'ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE',
  'ACCOUNT_QUARANTINE_RESOLVE',
  'PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE',
  'INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER',
  'MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT', 'TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE',
  'RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE', 'LEDGER_ADJUSTMENT',
  'NOTIFICATION_TEMPLATE_APPROVE', 'NOTIFICATION_SEND', 'CAMPAIGN_APPROVE', 'NOTIFICATION_RETRY', 'NOTIFICATION_SETTINGS_CHANGE',
  'WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_SETTLE', 'WHT_REMITTANCE_CANCEL', 'WHT_REMITTANCE_CORRECTION',
  'DOCUMENT_DOWNLOAD', 'REPORT_EXPORT', 'AUDIT_EXPORT', 'SETTINGS_GENERAL_CHANGE', 'SETTINGS_SECURITY_CHANGE'));
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_type";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_type" CHECK ("targetType" IN (
  'staff_account', 'staff_role', 'investor_user', 'investment_account', 'account_quarantine',
  'product', 'investment', 'investment_maturity', 'investment_interest_period', 'financial_transaction', 'reconciliation_item', 'ledger_currency',
  'notification_template_version', 'notification_request', 'notification_delivery', 'notification_settings', 'wht_remittance_batch',
  'document_download_request', 'report_export_job', 'admin_settings'));
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_shape";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_shape" CHECK (
     ("action" = 'ROLE_DEFINITION_CHANGE' AND "targetType" = 'staff_role' AND "targetStaffId" IS NULL)
  OR ("action" = 'STAFF_INVITE' AND "targetType" = 'staff_account' AND "targetStaffId" IS NULL)
  OR ("action" IN ('STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
                   'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE')
      AND "targetType" = 'staff_account' AND "targetStaffId" IS NOT NULL AND "targetId"::text = "targetStaffId"::text)
  OR ("action" = 'INVESTOR_DEACTIVATE' AND "targetType" = 'investor_user' AND "targetStaffId" IS NULL)
  OR ("action" IN ('ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE')
      AND "targetType" = 'investment_account' AND "targetStaffId" IS NULL)
  OR ("action" = 'ACCOUNT_QUARANTINE_RESOLVE' AND "targetType" = 'account_quarantine' AND "targetStaffId" IS NULL)
  OR ("action" IN ('PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE') AND "targetType" = 'product' AND "targetStaffId" IS NULL)
  OR ("action" IN ('INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER')
      AND "targetType" = 'investment' AND "targetStaffId" IS NULL)
  OR ("action" = 'MATURITY_SETTLEMENT' AND "targetType" = 'investment_maturity' AND "targetStaffId" IS NULL)
  OR ("action" = 'INTEREST_PAYMENT_SETTLEMENT' AND "targetType" = 'investment_interest_period' AND "targetStaffId" IS NULL)
  OR ("action" IN ('TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE') AND "targetType" = 'financial_transaction' AND "targetStaffId" IS NULL)
  OR ("action" IN ('RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE') AND "targetType" = 'reconciliation_item' AND "targetStaffId" IS NULL)
  OR ("action" = 'LEDGER_ADJUSTMENT' AND "targetType" = 'ledger_currency' AND "targetStaffId" IS NULL AND "targetId" ~ '^[A-Z]{3}$')
  OR ("action" = 'NOTIFICATION_TEMPLATE_APPROVE' AND "targetType" = 'notification_template_version' AND "targetStaffId" IS NULL)
  OR ("action" IN ('NOTIFICATION_SEND', 'CAMPAIGN_APPROVE') AND "targetType" = 'notification_request' AND "targetStaffId" IS NULL)
  OR ("action" = 'NOTIFICATION_RETRY' AND "targetType" = 'notification_delivery' AND "targetStaffId" IS NULL)
  OR ("action" = 'NOTIFICATION_SETTINGS_CHANGE' AND "targetType" = 'notification_settings' AND "targetStaffId" IS NULL AND "targetId" = 'global')
  OR ("action" IN ('WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_SETTLE', 'WHT_REMITTANCE_CANCEL', 'WHT_REMITTANCE_CORRECTION')
      AND "targetType" = 'wht_remittance_batch' AND "targetStaffId" IS NULL)
  OR ("action" = 'DOCUMENT_DOWNLOAD' AND "targetType" = 'document_download_request' AND "targetStaffId" IS NULL AND "targetVersion" = 0)
  OR ("action" IN ('REPORT_EXPORT', 'AUDIT_EXPORT') AND "targetType" = 'report_export_job' AND "targetStaffId" IS NULL AND "targetVersion" = 0)
  OR ("action" = 'SETTINGS_GENERAL_CHANGE' AND "targetType" = 'admin_settings' AND "targetStaffId" IS NULL AND "targetId" = 'general')
  OR ("action" = 'SETTINGS_SECURITY_CHANGE' AND "targetType" = 'admin_settings' AND "targetStaffId" IS NULL AND "targetId" = 'security'));

-- ── 6. Proposed permission key (catalogued, in NO role baseline, never auto-granted) ─────────────────────────────────
INSERT INTO "staff_permissions" ("key", "nonGrantable", "source") VALUES ('support.internal-notes.write', false, 'a8a9-proposed');

-- ── 7. No SUPPORT_REPLY template is seeded here: system templates are refused once the A7 custody guards are installed
--       (ADMIN_A7_AUTHZ_GUARDS.sql 1a). SUPPORT_REPLY events are still recorded (evidence) as TEMPLATE_NOT_APPROVED until a
--       reviewed template-seeding procedure exists (blocker A8-SUP-TEMPLATE in the readiness matrix).

-- ── 8. Fail-closed custody placeholders (until ADMIN_A8A9_AUTHZ_GUARDS.sql replaces them) ────────────────────────────
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "document_access_grants" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE UPDATE ON "support_tickets" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "support_messages" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "support_internal_notes" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "support_ticket_events" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "report_export_jobs" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "report_export_artifacts" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "report_export_retrievals" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "admin_setting_versions" FOR EACH ROW EXECUTE FUNCTION "admin_a8a9_authz_guard_pending"();
