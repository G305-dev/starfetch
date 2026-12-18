-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- Phase A7 — notifications, campaigns and the transactional notification outbox (additive; migration 29).
--
-- Adds ten tables. Nothing existing is altered except the approval engine's action / target whitelists (widened, the
-- same pattern as migrations 25 and 27). Every new table starts FAIL-CLOSED: the placeholder trigger
-- "zz_authz_evidence_guard" → admin_a7_authz_guard_pending refuses every write until the key-custody guards in
-- docs/admin/sql/ADMIN_A7_AUTHZ_GUARDS.sql are installed (owner role, after the A4/A5 guards).
--
-- Integrity rules enforced here for every role (custody rules — who may write — live in the guard script):
--   * template versions are immutable content; their contentHash is derived HERE (the application cannot choose it);
--   * request / campaign versions are immutable; their bindingHash (template version + content hash + variables +
--     audience + channels + schedule + version number) is derived HERE and is what an approval binds;
--   * settings versions are append-only, numbered 1..n without gaps, hash derived here;
--   * events and messages are insert-only; a message carries the template version, its content hash and the variables
--     (never pre-rendered HTML); one message per (source, recipient) by a UNIQUE dedupe key;
--   * deliveries follow a forward-only state machine (QUEUED → SENDING → ACCEPTED | RETRYING | FAILED | UNCERTAIN |
--     SUPPRESSED; in-app QUEUED → DELIVERED → READ); ACCEPTED is the strongest e-mail state (no provider confirmation
--     exists, so DELIVERED is in-app only); one live delivery per (message, channel);
--   * delivery attempts are append-only except a single outcome write.
-- Rollback (before any A7 data matters): docs/admin/ADMIN_A6_A7_STAGED_MIGRATION.md (DROP of the ten tables + restoring
-- the migration-28 whitelists). After production data exists, forward-fix only.
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════

-- ── 0. Helpers ─────────────────────────────────────────────────────────────────────────────────────────────────
-- Length-prefixed UTF-8 field (octets:value) so concatenated canonical forms are unambiguous.
CREATE FUNCTION "a7_lp"(v TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN v IS NULL THEN '-' ELSE octet_length(v)::text || ':' || v END
$$;
CREATE FUNCTION "a7_sha256"(v TEXT) RETURNS CHAR(64) LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(v, 'UTF8')), 'hex')
$$;

-- ── 1. Templates ───────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE "notification_templates" (
  "id"               UUID           NOT NULL,
  "templateKey"      VARCHAR(64)    NOT NULL,
  "name"             VARCHAR(120)   NOT NULL,
  "category"         VARCHAR(16)    NOT NULL,
  "audience"         VARCHAR(8)     NOT NULL,
  "eventType"        VARCHAR(48),
  "status"           VARCHAR(10)    NOT NULL DEFAULT 'ACTIVE',
  "activeVersionId"  UUID,
  "version"          INTEGER        NOT NULL DEFAULT 1,
  "createdByStaffId" UUID,
  "createdAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"    TEXT,
  CONSTRAINT "notification_templates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_templates_key" CHECK ("templateKey" ~ '^[a-z][a-z0-9_.-]{2,63}$'),
  CONSTRAINT "notification_templates_name" CHECK (char_length(btrim("name")) BETWEEN 3 AND 120),
  CONSTRAINT "notification_templates_category" CHECK ("category" IN ('TRANSACTIONAL', 'SECURITY', 'INTERNAL', 'MARKETING')),
  CONSTRAINT "notification_templates_audience" CHECK ("audience" IN ('INVESTOR', 'STAFF')),
  CONSTRAINT "notification_templates_audience_category" CHECK (("audience" = 'STAFF') = ("category" = 'INTERNAL')),
  CONSTRAINT "notification_templates_event" CHECK ("eventType" IS NULL OR ("eventType" ~ '^[A-Z][A-Z0-9_]{2,47}$' AND "category" <> 'MARKETING')),
  CONSTRAINT "notification_templates_status" CHECK ("status" IN ('ACTIVE', 'RETIRED')),
  CONSTRAINT "notification_templates_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "notification_templates_templateKey_key" ON "notification_templates" ("templateKey");
CREATE UNIQUE INDEX "notification_templates_eventType_key" ON "notification_templates" ("eventType");
ALTER TABLE "notification_templates"
  ADD CONSTRAINT "notification_templates_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "notification_template_versions" (
  "id"                UUID           NOT NULL,
  "templateId"        UUID           NOT NULL,
  "versionNo"         INTEGER        NOT NULL,
  "status"            VARCHAR(12)    NOT NULL DEFAULT 'DRAFT',
  "channels"          VARCHAR(8)[]   NOT NULL,
  "subject"           VARCHAR(200),
  "bodyText"          TEXT,
  "inAppTitle"        VARCHAR(120)   NOT NULL,
  "inAppBody"         VARCHAR(1000)  NOT NULL,
  "ctaUrl"            VARCHAR(500),
  "variables"         VARCHAR(40)[]  NOT NULL DEFAULT ARRAY[]::VARCHAR(40)[],
  "contentHash"       CHAR(64)       NOT NULL,
  "createdByStaffId"  UUID,
  "approvalRequestId" UUID,
  "approvedByStaffId" UUID,
  "approvedAt"        TIMESTAMPTZ(3),
  "createdAt"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"     TEXT,
  CONSTRAINT "notification_template_versions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_template_versions_no" CHECK ("versionNo" >= 1),
  CONSTRAINT "notification_template_versions_status" CHECK ("status" IN ('DRAFT', 'APPROVED', 'SUPERSEDED')),
  CONSTRAINT "notification_template_versions_channels" CHECK (cardinality("channels") BETWEEN 1 AND 2 AND "channels" <@ ARRAY['IN_APP', 'EMAIL']::VARCHAR(8)[]),
  CONSTRAINT "notification_template_versions_email" CHECK (NOT ('EMAIL' = ANY ("channels")) OR (char_length(btrim("subject")) BETWEEN 3 AND 200 AND char_length("bodyText") BETWEEN 1 AND 5000)),
  CONSTRAINT "notification_template_versions_title" CHECK (char_length(btrim("inAppTitle")) BETWEEN 3 AND 120 AND "inAppTitle" !~ '[\r\n]'),
  CONSTRAINT "notification_template_versions_subject" CHECK ("subject" IS NULL OR "subject" !~ '[\r\n]'),
  CONSTRAINT "notification_template_versions_body" CHECK (char_length("inAppBody") BETWEEN 1 AND 1000),
  CONSTRAINT "notification_template_versions_cta" CHECK ("ctaUrl" IS NULL OR "ctaUrl" ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~!$&''()*+,;=:@%/-]*)?(\?[A-Za-z0-9._~!$&''()*+,;=:@%/?-]*)?$'),
  CONSTRAINT "notification_template_versions_vars" CHECK (cardinality("variables") <= 20),
  CONSTRAINT "notification_template_versions_hash" CHECK ("contentHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "notification_template_versions_approved" CHECK (("status" = 'DRAFT') = ("approvedAt" IS NULL) AND ("approvedAt" IS NULL) = ("approvalRequestId" IS NULL))
);
CREATE UNIQUE INDEX "notification_template_versions_templateId_versionNo_key" ON "notification_template_versions" ("templateId", "versionNo");
CREATE UNIQUE INDEX "notification_template_versions_one_approved" ON "notification_template_versions" ("templateId") WHERE "status" = 'APPROVED';
CREATE UNIQUE INDEX "notification_template_versions_approvalRequestId_key" ON "notification_template_versions" ("approvalRequestId");
ALTER TABLE "notification_template_versions"
  ADD CONSTRAINT "notification_template_versions_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "notification_templates"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_template_versions_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_template_versions_approvedByStaffId_fkey" FOREIGN KEY ("approvedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_template_versions_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "notification_templates"
  ADD CONSTRAINT "notification_templates_activeVersionId_fkey" FOREIGN KEY ("activeVersionId") REFERENCES "notification_template_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Canonical content hash (byte-identical to templateContentHash() in src/modules/admin/a7/a7-rules.ts).
CREATE FUNCTION "a7_template_content_hash"(p_template UUID, p_category TEXT, p_version_no INT, p_channels TEXT[], p_subject TEXT, p_body TEXT,
                                           p_title TEXT, p_in_app TEXT, p_cta TEXT, p_vars TEXT[]) RETURNS CHAR(64)
LANGUAGE sql IMMUTABLE AS $$
  SELECT "a7_sha256"('starfetch.a7.template.v1' || chr(10) || concat_ws(chr(10),
    "a7_lp"(p_template::text), "a7_lp"(p_category), "a7_lp"(p_version_no::text), "a7_lp"(array_to_string(p_channels, ',')),
    "a7_lp"(p_subject), "a7_lp"(p_body), "a7_lp"(p_title), "a7_lp"(p_in_app), "a7_lp"(p_cta), "a7_lp"(array_to_string(p_vars, ','))))
$$;

CREATE FUNCTION "notification_templates_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'notification templates are never deleted (retire them)' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."activeVersionId" IS NOT NULL OR NEW."version" <> 1 OR NEW."status" <> 'ACTIVE' THEN
      RAISE EXCEPTION 'a template is created ACTIVE, version 1, without an active version' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."templateKey" <> OLD."templateKey" OR NEW."category" <> OLD."category" OR NEW."audience" <> OLD."audience"
     OR NEW."eventType" IS DISTINCT FROM OLD."eventType" OR NEW."createdByStaffId" IS DISTINCT FROM OLD."createdByStaffId" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'template identity, category, audience and event binding are immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN RAISE EXCEPTION 'template version must advance by one' USING ERRCODE = '23514'; END IF;
  IF OLD."status" = 'RETIRED' THEN RAISE EXCEPTION 'a retired template is final' USING ERRCODE = '55000'; END IF;
  IF NEW."activeVersionId" IS DISTINCT FROM OLD."activeVersionId" THEN
    SELECT * INTO v FROM "notification_template_versions" WHERE "id" = NEW."activeVersionId";
    IF v."id" IS NULL OR v."templateId" <> NEW."id" OR v."status" <> 'APPROVED' THEN
      RAISE EXCEPTION 'the active version must be an APPROVED version of this template' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_templates_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_templates"
  FOR EACH ROW EXECUTE FUNCTION "notification_templates_integrity"();
CREATE TRIGGER "notification_templates_no_truncate" BEFORE TRUNCATE ON "notification_templates" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "notification_template_versions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cat TEXT;
  aud TEXT;
  nxt INT;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'template versions are never deleted' USING ERRCODE = '55000'; END IF;
  SELECT t."category", t."audience" INTO cat, aud FROM "notification_templates" t WHERE t."id" = NEW."templateId";
  IF cat IS NULL THEN RAISE EXCEPTION 'unknown template' USING ERRCODE = '23503'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."approvedAt" IS NOT NULL OR NEW."approvalRequestId" IS NOT NULL OR NEW."approvedByStaffId" IS NOT NULL THEN
      RAISE EXCEPTION 'a template version is created as DRAFT' USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(max("versionNo"), 0) + 1 INTO nxt FROM "notification_template_versions" WHERE "templateId" = NEW."templateId";
    IF NEW."versionNo" <> nxt THEN RAISE EXCEPTION 'template versions are numbered 1..n without gaps (expected %)', nxt USING ERRCODE = '23514'; END IF;
    IF aud = 'STAFF' AND NEW."channels" <> ARRAY['IN_APP']::VARCHAR(8)[] THEN
      RAISE EXCEPTION 'staff notifications are in-app only' USING ERRCODE = '23514';
    END IF;
    NEW."contentHash" := "a7_template_content_hash"(NEW."templateId", cat, NEW."versionNo", NEW."channels"::text[], NEW."subject", NEW."bodyText",
                                                    NEW."inAppTitle", NEW."inAppBody", NEW."ctaUrl", NEW."variables"::text[]);
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'approvalRequestId', 'approvedByStaffId', 'approvedAt', 'updatedAt', 'authzEvidence'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'approvalRequestId', 'approvedByStaffId', 'approvedAt', 'updatedAt', 'authzEvidence']) THEN
    RAISE EXCEPTION 'template version % content is immutable (create a new version)', OLD."id" USING ERRCODE = '55000';
  END IF;
  IF NOT ((OLD."status" = 'DRAFT' AND NEW."status" = 'APPROVED') OR (OLD."status" = 'APPROVED' AND NEW."status" = 'SUPERSEDED')) THEN
    RAISE EXCEPTION 'template version status % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF OLD."status" = 'APPROVED' AND (NEW."approvalRequestId" IS DISTINCT FROM OLD."approvalRequestId" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt"
                                   OR NEW."approvedByStaffId" IS DISTINCT FROM OLD."approvedByStaffId") THEN
    RAISE EXCEPTION 'approval facts are immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW."status" = 'APPROVED' AND (NEW."approvedByStaffId" IS NULL OR NEW."approvedByStaffId" IS NOT DISTINCT FROM NEW."createdByStaffId") THEN
    RAISE EXCEPTION 'a template version is approved by a person other than its author' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_template_versions_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_template_versions"
  FOR EACH ROW EXECUTE FUNCTION "notification_template_versions_integrity"();
CREATE TRIGGER "notification_template_versions_no_truncate" BEFORE TRUNCATE ON "notification_template_versions" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 2. Manual notifications and campaigns (one table; immutable versions) ──────────────────────────────────────
CREATE TABLE "notification_requests" (
  "id"                 UUID           NOT NULL,
  "kind"               VARCHAR(8)     NOT NULL,
  "reference"          VARCHAR(24)    NOT NULL,
  "name"               VARCHAR(120)   NOT NULL,
  "objective"          VARCHAR(24),
  "status"             VARCHAR(12)    NOT NULL DEFAULT 'DRAFT',
  "currentVersionId"   UUID,
  "version"            INTEGER        NOT NULL DEFAULT 1,
  "createdByStaffId"   UUID           NOT NULL,
  "approvalRequestId"  UUID,
  "approvedVersionId"  UUID,
  "approvedBindingHash" CHAR(64),
  "approvedAt"         TIMESTAMPTZ(3),
  "publishedAt"        TIMESTAMPTZ(3),
  "publishedByStaffId" UUID,
  "scheduledFor"       TIMESTAMPTZ(3),
  "cancelledAt"        TIMESTAMPTZ(3),
  "cancelledByStaffId" UUID,
  "cancelReason"       VARCHAR(2000),
  "fanoutCursor"       UUID,
  "fanoutStartedAt"    TIMESTAMPTZ(3),
  "fanoutCompletedAt"  TIMESTAMPTZ(3),
  "recipientCount"     INTEGER,
  "fanoutRecipientLimit" INTEGER,
  "fanoutHoldReason"   VARCHAR(48),
  "fanoutHeldAt"       TIMESTAMPTZ(3),
  "createdAt"          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"      TEXT,
  CONSTRAINT "notification_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_requests_kind" CHECK ("kind" IN ('MANUAL', 'CAMPAIGN')),
  CONSTRAINT "notification_requests_reference" CHECK (("kind" = 'MANUAL' AND "reference" ~ '^SFN-[0-9A-HJKMNP-TV-Z]{10}$') OR ("kind" = 'CAMPAIGN' AND "reference" ~ '^SFC-[0-9A-HJKMNP-TV-Z]{10}$')),
  CONSTRAINT "notification_requests_name" CHECK (char_length(btrim("name")) BETWEEN 3 AND 120),
  CONSTRAINT "notification_requests_objective" CHECK (("kind" = 'CAMPAIGN') = ("objective" IS NOT NULL) AND ("objective" IS NULL OR "objective" IN ('PRODUCT_AWARENESS', 'EDUCATION', 'SERVICE_UPDATE', 'ENGAGEMENT'))),
  CONSTRAINT "notification_requests_status" CHECK ("status" IN ('DRAFT', 'APPROVED', 'SCHEDULED', 'DISPATCHING', 'COMPLETED', 'CANCELLED')),
  CONSTRAINT "notification_requests_approved_kind" CHECK ("status" <> 'APPROVED' OR "kind" = 'CAMPAIGN'),
  CONSTRAINT "notification_requests_version" CHECK ("version" >= 1),
  CONSTRAINT "notification_requests_count" CHECK ("recipientCount" IS NULL OR "recipientCount" >= 0),
  -- Fan-out bound: frozen when dispatch starts (the effective recipient cap at that moment); never exceeded.
  CONSTRAINT "notification_requests_limit" CHECK ("fanoutRecipientLimit" IS NULL OR "fanoutRecipientLimit" >= 1),
  CONSTRAINT "notification_requests_within_limit" CHECK ("recipientCount" IS NULL OR "fanoutRecipientLimit" IS NULL OR "recipientCount" <= "fanoutRecipientLimit"),
  CONSTRAINT "notification_requests_dispatch_limit" CHECK ("status" NOT IN ('DISPATCHING', 'COMPLETED') OR "fanoutRecipientLimit" IS NOT NULL),
  -- A held dispatch (audience over the cap at start or while paging) stays held until a person cancels it.
  CONSTRAINT "notification_requests_hold" CHECK (("fanoutHoldReason" IS NULL) = ("fanoutHeldAt" IS NULL)
      AND ("fanoutHoldReason" IS NULL OR ("fanoutHoldReason" ~ '^[A-Z][A-Z0-9_]{2,47}$' AND "status" IN ('SCHEDULED', 'DISPATCHING', 'CANCELLED')))),
  CONSTRAINT "notification_requests_cancel" CHECK (("status" = 'CANCELLED') = ("cancelledAt" IS NOT NULL))
);
CREATE UNIQUE INDEX "notification_requests_reference_key" ON "notification_requests" ("reference");
CREATE INDEX "notification_requests_status_idx" ON "notification_requests" ("kind", "status", "createdAt");
CREATE INDEX "notification_requests_due_idx" ON "notification_requests" ("status", "scheduledFor") WHERE "status" IN ('SCHEDULED', 'DISPATCHING');
ALTER TABLE "notification_requests"
  ADD CONSTRAINT "notification_requests_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_requests_publishedByStaffId_fkey" FOREIGN KEY ("publishedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_requests_cancelledByStaffId_fkey" FOREIGN KEY ("cancelledByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_requests_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "notification_request_versions" (
  "id"                UUID           NOT NULL,
  "requestId"         UUID           NOT NULL,
  "versionNo"         INTEGER        NOT NULL,
  "templateVersionId" UUID           NOT NULL,
  "contentHash"       CHAR(64)       NOT NULL,
  "purpose"           VARCHAR(500)   NOT NULL,
  "productId"         UUID,
  "variables"         JSONB          NOT NULL DEFAULT '{}'::jsonb,
  "audience"          JSONB          NOT NULL,
  "channels"          VARCHAR(8)[]   NOT NULL,
  "scheduledFor"      TIMESTAMPTZ(3),
  "bindingHash"       CHAR(64)       NOT NULL,
  "createdByStaffId"  UUID           NOT NULL,
  "createdAt"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"     TEXT,
  CONSTRAINT "notification_request_versions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_request_versions_no" CHECK ("versionNo" >= 1),
  CONSTRAINT "notification_request_versions_purpose" CHECK (char_length(btrim("purpose")) BETWEEN 8 AND 500),
  CONSTRAINT "notification_request_versions_vars" CHECK (jsonb_typeof("variables") = 'object'),
  CONSTRAINT "notification_request_versions_audience" CHECK (jsonb_typeof("audience") = 'object' AND "audience" ->> 'kind' IN ('ALL_INVESTORS', 'ACCOUNT_STATUS', 'ACCOUNTS', 'INVESTORS')),
  CONSTRAINT "notification_request_versions_channels" CHECK (cardinality("channels") BETWEEN 1 AND 2 AND "channels" <@ ARRAY['IN_APP', 'EMAIL']::VARCHAR(8)[]),
  CONSTRAINT "notification_request_versions_hash" CHECK ("contentHash" ~ '^[0-9a-f]{64}$' AND "bindingHash" ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX "notification_request_versions_requestId_versionNo_key" ON "notification_request_versions" ("requestId", "versionNo");
ALTER TABLE "notification_request_versions"
  ADD CONSTRAINT "notification_request_versions_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "notification_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_request_versions_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_request_versions_templateVersionId_fkey" FOREIGN KEY ("templateVersionId") REFERENCES "notification_template_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_request_versions_createdByStaffId_fkey" FOREIGN KEY ("createdByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "notification_requests"
  ADD CONSTRAINT "notification_requests_currentVersionId_fkey" FOREIGN KEY ("currentVersionId") REFERENCES "notification_request_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_requests_approvedVersionId_fkey" FOREIGN KEY ("approvedVersionId") REFERENCES "notification_request_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION "notification_request_versions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rq RECORD;
  tv RECORD;
  cat TEXT;
  aud TEXT;
  nxt INT;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'request versions are immutable' USING ERRCODE = '55000'; END IF;
  SELECT * INTO rq FROM "notification_requests" WHERE "id" = NEW."requestId";
  IF rq."id" IS NULL THEN RAISE EXCEPTION 'unknown request' USING ERRCODE = '23503'; END IF;
  IF rq."status" <> 'DRAFT' THEN RAISE EXCEPTION 'versions are added only while the request is DRAFT' USING ERRCODE = '23514'; END IF;
  SELECT COALESCE(max("versionNo"), 0) + 1 INTO nxt FROM "notification_request_versions" WHERE "requestId" = NEW."requestId";
  IF NEW."versionNo" <> nxt THEN RAISE EXCEPTION 'request versions are numbered 1..n without gaps (expected %)', nxt USING ERRCODE = '23514'; END IF;
  SELECT * INTO tv FROM "notification_template_versions" WHERE "id" = NEW."templateVersionId";
  SELECT t."category", t."audience" INTO cat, aud FROM "notification_templates" t WHERE t."id" = tv."templateId";
  IF tv."id" IS NULL OR tv."status" <> 'APPROVED' OR tv."contentHash" <> NEW."contentHash" THEN
    RAISE EXCEPTION 'TEMPLATE_VERSION_NOT_APPROVED: a request binds an APPROVED template version and its exact content hash' USING ERRCODE = '23514';
  END IF;
  IF aud <> 'INVESTOR' OR (rq."kind" = 'CAMPAIGN') <> (cat = 'MARKETING') OR cat = 'SECURITY' THEN
    RAISE EXCEPTION 'TEMPLATE_CATEGORY_MISMATCH: campaigns use MARKETING investor templates; manual notices use TRANSACTIONAL investor templates' USING ERRCODE = '23514';
  END IF;
  IF NOT (NEW."channels" <@ tv."channels") THEN RAISE EXCEPTION 'requested channels must be supported by the template version' USING ERRCODE = '23514'; END IF;
  IF NEW."productId" IS NOT NULL AND (rq."kind" <> 'CAMPAIGN' OR NOT EXISTS (SELECT 1 FROM "products" p WHERE p."id" = NEW."productId" AND p."status"::text = 'PUBLISHED')) THEN
    RAISE EXCEPTION 'PRODUCT_REFERENCE_INVALID: only a campaign may reference a product, and only a PUBLISHED one' USING ERRCODE = '23514';
  END IF;
  NEW."bindingHash" := "a7_sha256"('starfetch.a7.request-version.v1' || chr(10) || concat_ws(chr(10),
    "a7_lp"(NEW."requestId"::text), "a7_lp"(NEW."versionNo"::text), "a7_lp"(NEW."templateVersionId"::text), "a7_lp"(NEW."contentHash"),
    "a7_lp"(NEW."purpose"), "a7_lp"(NEW."productId"::text), "a7_lp"(NEW."variables"::text), "a7_lp"(NEW."audience"::text), "a7_lp"(array_to_string(NEW."channels", ',')),
    "a7_lp"(CASE WHEN NEW."scheduledFor" IS NULL THEN NULL ELSE floor(extract(epoch FROM NEW."scheduledFor") * 1000)::bigint::text END)));
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_request_versions_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_request_versions"
  FOR EACH ROW EXECUTE FUNCTION "notification_request_versions_integrity"();
CREATE TRIGGER "notification_request_versions_no_truncate" BEFORE TRUNCATE ON "notification_request_versions" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE FUNCTION "notification_requests_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v RECORD;
  ok BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'notification requests are never deleted (cancel them)' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'DRAFT' OR NEW."version" <> 1 OR NEW."currentVersionId" IS NOT NULL OR NEW."approvalRequestId" IS NOT NULL OR NEW."approvedAt" IS NOT NULL
       OR NEW."publishedAt" IS NOT NULL OR NEW."fanoutStartedAt" IS NOT NULL OR NEW."recipientCount" IS NOT NULL THEN
      RAISE EXCEPTION 'a request is created DRAFT, version 1, without versions or approval' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."kind" <> OLD."kind" OR NEW."reference" <> OLD."reference" OR NEW."createdByStaffId" <> OLD."createdByStaffId" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'request identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW."currentVersionId" IS DISTINCT FROM OLD."currentVersionId" THEN
    IF OLD."status" <> 'DRAFT' THEN RAISE EXCEPTION 'the content of a request is frozen after approval' USING ERRCODE = '55000'; END IF;
    SELECT * INTO v FROM "notification_request_versions" WHERE "id" = NEW."currentVersionId";
    IF v."id" IS NULL OR v."requestId" <> NEW."id" THEN RAISE EXCEPTION 'current version must belong to this request' USING ERRCODE = '23514'; END IF;
  END IF;
  ok := (OLD."status" = NEW."status")
     OR (OLD."status" = 'DRAFT' AND NEW."status" IN ('SCHEDULED', 'APPROVED', 'CANCELLED'))
     OR (OLD."status" = 'APPROVED' AND NEW."status" IN ('SCHEDULED', 'CANCELLED'))
     OR (OLD."status" = 'SCHEDULED' AND NEW."status" IN ('DISPATCHING', 'CANCELLED'))
     OR (OLD."status" = 'DISPATCHING' AND NEW."status" IN ('COMPLETED', 'CANCELLED'));
  IF NOT ok OR OLD."status" IN ('COMPLETED', 'CANCELLED') THEN
    RAISE EXCEPTION 'request status % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF OLD."status" = 'DRAFT' AND NEW."status" IN ('SCHEDULED', 'APPROVED') THEN
    SELECT * INTO v FROM "notification_request_versions" WHERE "id" = NEW."approvedVersionId";
    IF NEW."approvalRequestId" IS NULL OR NEW."approvedAt" IS NULL OR v."id" IS NULL OR v."id" <> NEW."currentVersionId"
       OR v."bindingHash" <> NEW."approvedBindingHash" OR NEW."scheduledFor" IS DISTINCT FROM v."scheduledFor" THEN
      RAISE EXCEPTION 'approval binds the current version, its binding hash and schedule' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW."approvedVersionId" IS DISTINCT FROM OLD."approvedVersionId" OR NEW."approvedBindingHash" IS DISTINCT FROM OLD."approvedBindingHash"
     OR NEW."approvalRequestId" IS DISTINCT FROM OLD."approvalRequestId" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt" THEN
    RAISE EXCEPTION 'approval facts are written once, by the approval' USING ERRCODE = '55000';
  END IF;
  IF OLD."status" <> 'DRAFT' AND NEW."scheduledFor" IS DISTINCT FROM OLD."scheduledFor" THEN
    RAISE EXCEPTION 'the schedule is frozen by the approval' USING ERRCODE = '55000';
  END IF;
  IF OLD."status" = 'APPROVED' AND NEW."status" = 'SCHEDULED'
     AND (NEW."publishedAt" IS NULL OR NEW."publishedByStaffId" IS NULL OR NEW."publishedByStaffId" = NEW."createdByStaffId") THEN
    RAISE EXCEPTION 'a campaign is published by a person other than its author' USING ERRCODE = '23514';
  END IF;
  IF (NEW."publishedAt" IS DISTINCT FROM OLD."publishedAt" OR NEW."publishedByStaffId" IS DISTINCT FROM OLD."publishedByStaffId")
     AND NOT (OLD."status" = 'APPROVED' AND NEW."status" = 'SCHEDULED') THEN
    RAISE EXCEPTION 'publication facts are written once, by the publication' USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 AND NOT (OLD."status" IN ('SCHEDULED', 'DISPATCHING') AND NEW."status" IN ('DISPATCHING', 'COMPLETED', 'SCHEDULED') AND NEW."version" = OLD."version") THEN
    RAISE EXCEPTION 'request version must advance by one (dispatch progress keeps it)' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_requests_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_requests"
  FOR EACH ROW EXECUTE FUNCTION "notification_requests_integrity"();
CREATE TRIGGER "notification_requests_no_truncate" BEFORE TRUNCATE ON "notification_requests" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 3. Settings (typed jsonb, append-only versions) ────────────────────────────────────────────────────────────
CREATE TABLE "notification_settings_versions" (
  "id"                UUID           NOT NULL,
  "versionNo"         INTEGER        NOT NULL,
  "settings"          JSONB          NOT NULL,
  "settingsHash"      CHAR(64)       NOT NULL,
  "approvalRequestId" UUID           NOT NULL,
  "requestedByStaffId" UUID          NOT NULL,
  "approvedByStaffId" UUID           NOT NULL,
  "createdAt"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"     TEXT,
  CONSTRAINT "notification_settings_versions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_settings_versions_no" CHECK ("versionNo" >= 1),
  CONSTRAINT "notification_settings_versions_shape" CHECK (jsonb_typeof("settings") = 'object' AND "settings" ->> 'schemaVersion' = '1'),
  CONSTRAINT "notification_settings_versions_independent" CHECK ("approvedByStaffId" <> "requestedByStaffId")
);
CREATE UNIQUE INDEX "notification_settings_versions_versionNo_key" ON "notification_settings_versions" ("versionNo");
CREATE UNIQUE INDEX "notification_settings_versions_approvalRequestId_key" ON "notification_settings_versions" ("approvalRequestId");
ALTER TABLE "notification_settings_versions"
  ADD CONSTRAINT "notification_settings_versions_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_settings_versions_requestedByStaffId_fkey" FOREIGN KEY ("requestedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_settings_versions_approvedByStaffId_fkey" FOREIGN KEY ("approvedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "notification_settings_versions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  nxt INT;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'settings versions are append-only' USING ERRCODE = '55000'; END IF;
  SELECT COALESCE(max("versionNo"), 0) + 1 INTO nxt FROM "notification_settings_versions";
  IF NEW."versionNo" <> nxt THEN RAISE EXCEPTION 'settings versions are numbered 1..n without gaps (expected %)', nxt USING ERRCODE = '23514'; END IF;
  NEW."settingsHash" := "a7_sha256"('starfetch.a7.settings.v1' || chr(10) || NEW."versionNo"::text || chr(10) || NEW."settings"::text);
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_settings_versions_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_settings_versions"
  FOR EACH ROW EXECUTE FUNCTION "notification_settings_versions_integrity"();
CREATE TRIGGER "notification_settings_versions_no_truncate" BEFORE TRUNCATE ON "notification_settings_versions" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 4. Outbox: events (committed domain evidence), messages, deliveries, attempts ─────────────────────────────
CREATE TABLE "notification_events" (
  "id"                UUID           NOT NULL,
  "eventType"         VARCHAR(48)    NOT NULL,
  "sourceType"        VARCHAR(40)    NOT NULL,
  "sourceId"          VARCHAR(80)    NOT NULL,
  "audience"          VARCHAR(8)     NOT NULL,
  "approvalRequestId" UUID,
  "dedupeKey"         VARCHAR(200)   NOT NULL,
  "data"              JSONB          NOT NULL DEFAULT '{}'::jsonb,
  "recipientCount"    INTEGER        NOT NULL DEFAULT 0,
  "occurredAt"        TIMESTAMPTZ(3) NOT NULL,
  "insertTxid"        BIGINT         NOT NULL DEFAULT ((pg_current_xact_id())::text)::bigint,
  "createdAt"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "authzEvidence"     TEXT,
  CONSTRAINT "notification_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_events_type" CHECK ("eventType" ~ '^[A-Z][A-Z0-9_]{2,47}$'),
  CONSTRAINT "notification_events_audience" CHECK ("audience" IN ('INVESTOR', 'STAFF')),
  CONSTRAINT "notification_events_data" CHECK (jsonb_typeof("data") = 'object'),
  CONSTRAINT "notification_events_count" CHECK ("recipientCount" >= 0)
);
CREATE UNIQUE INDEX "notification_events_dedupeKey_key" ON "notification_events" ("dedupeKey");
CREATE INDEX "notification_events_type_idx" ON "notification_events" ("eventType", "occurredAt");
CREATE FUNCTION "notification_events_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'notification events are insert-only' USING ERRCODE = '55000'; END IF;
  IF NEW."insertTxid" <> ((pg_current_xact_id())::text)::bigint THEN RAISE EXCEPTION 'insertTxid is set by the database' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_events_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_events" FOR EACH ROW EXECUTE FUNCTION "notification_events_integrity"();
CREATE TRIGGER "notification_events_no_truncate" BEFORE TRUNCATE ON "notification_events" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE TABLE "notification_messages" (
  "id"                UUID           NOT NULL,
  "eventId"           UUID,
  "requestId"         UUID,
  "requestVersionId"  UUID,
  "recipientKind"     VARCHAR(8)     NOT NULL,
  "recipientUserId"   UUID,
  "recipientStaffId"  UUID,
  "category"          VARCHAR(16)    NOT NULL,
  "templateVersionId" UUID           NOT NULL,
  "contentHash"       CHAR(64)       NOT NULL,
  "variables"         JSONB          NOT NULL DEFAULT '{}'::jsonb,
  "dedupeKey"         VARCHAR(200)   NOT NULL,
  "insertTxid"        BIGINT         NOT NULL DEFAULT ((pg_current_xact_id())::text)::bigint,
  "createdAt"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notification_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_messages_source" CHECK (("eventId" IS NULL) <> ("requestId" IS NULL) AND ("requestId" IS NULL) = ("requestVersionId" IS NULL)),
  CONSTRAINT "notification_messages_recipient" CHECK (("recipientKind" = 'INVESTOR' AND "recipientUserId" IS NOT NULL AND "recipientStaffId" IS NULL)
                                                    OR ("recipientKind" = 'STAFF' AND "recipientStaffId" IS NOT NULL AND "recipientUserId" IS NULL)),
  CONSTRAINT "notification_messages_category" CHECK ("category" IN ('TRANSACTIONAL', 'SECURITY', 'INTERNAL', 'MARKETING')),
  CONSTRAINT "notification_messages_vars" CHECK (jsonb_typeof("variables") = 'object')
);
CREATE UNIQUE INDEX "notification_messages_dedupeKey_key" ON "notification_messages" ("dedupeKey");
CREATE INDEX "notification_messages_user_idx" ON "notification_messages" ("recipientUserId", "createdAt") WHERE "recipientUserId" IS NOT NULL;
CREATE INDEX "notification_messages_staff_idx" ON "notification_messages" ("recipientStaffId", "createdAt") WHERE "recipientStaffId" IS NOT NULL;
CREATE INDEX "notification_messages_request_idx" ON "notification_messages" ("requestId", "recipientUserId") WHERE "requestId" IS NOT NULL;
ALTER TABLE "notification_messages"
  ADD CONSTRAINT "notification_messages_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "notification_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_messages_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "notification_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_messages_requestVersionId_fkey" FOREIGN KEY ("requestVersionId") REFERENCES "notification_request_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_messages_templateVersionId_fkey" FOREIGN KEY ("templateVersionId") REFERENCES "notification_template_versions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_messages_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_messages_recipientStaffId_fkey" FOREIGN KEY ("recipientStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "notification_messages_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tv RECORD;
  cat TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'notification messages are immutable' USING ERRCODE = '55000'; END IF;
  IF NEW."insertTxid" <> ((pg_current_xact_id())::text)::bigint THEN RAISE EXCEPTION 'insertTxid is set by the database' USING ERRCODE = '23514'; END IF;
  SELECT * INTO tv FROM "notification_template_versions" WHERE "id" = NEW."templateVersionId";
  SELECT t."category" INTO cat FROM "notification_templates" t WHERE t."id" = tv."templateId";
  IF tv."id" IS NULL OR tv."status" <> 'APPROVED' OR tv."contentHash" <> NEW."contentHash" OR cat <> NEW."category" THEN
    RAISE EXCEPTION 'TEMPLATE_VERSION_NOT_APPROVED: a message uses the APPROVED template version, its content hash and category' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_messages_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_messages" FOR EACH ROW EXECUTE FUNCTION "notification_messages_integrity"();
CREATE TRIGGER "notification_messages_no_truncate" BEFORE TRUNCATE ON "notification_messages" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE TABLE "notification_deliveries" (
  "id"                UUID           NOT NULL,
  "messageId"         UUID           NOT NULL,
  "channel"           VARCHAR(8)     NOT NULL,
  "generation"        INTEGER        NOT NULL DEFAULT 1,
  "status"            VARCHAR(12)    NOT NULL DEFAULT 'QUEUED',
  "attemptCount"      INTEGER        NOT NULL DEFAULT 0,
  "nextAttemptAt"     TIMESTAMPTZ(3),
  "leaseToken"        UUID,
  "leaseExpiresAt"    TIMESTAMPTZ(3),
  "lastErrorCode"     VARCHAR(48),
  "emailMessageId"    VARCHAR(160),
  "suppressionReason" VARCHAR(40),
  "retryOfDeliveryId" UUID,
  "retryApprovalId"   UUID,
  "queuedAt"          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "acceptedAt"        TIMESTAMPTZ(3),
  "deliveredAt"       TIMESTAMPTZ(3),
  "readAt"            TIMESTAMPTZ(3),
  "failedAt"          TIMESTAMPTZ(3),
  "cancelledAt"       TIMESTAMPTZ(3),
  "updatedAt"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "insertTxid"        BIGINT         NOT NULL DEFAULT ((pg_current_xact_id())::text)::bigint,
  CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_deliveries_channel" CHECK ("channel" IN ('IN_APP', 'EMAIL')),
  CONSTRAINT "notification_deliveries_status" CHECK ("status" IN ('QUEUED', 'SENDING', 'ACCEPTED', 'DELIVERED', 'READ', 'RETRYING', 'FAILED', 'SUPPRESSED', 'CANCELLED', 'UNCERTAIN')),
  CONSTRAINT "notification_deliveries_channel_status" CHECK (("channel" = 'EMAIL' AND "status" NOT IN ('DELIVERED', 'READ')) OR ("channel" = 'IN_APP' AND "status" NOT IN ('SENDING', 'ACCEPTED', 'RETRYING', 'UNCERTAIN'))),
  CONSTRAINT "notification_deliveries_generation" CHECK ("generation" >= 1 AND ("generation" = 1) = ("retryOfDeliveryId" IS NULL) AND ("retryOfDeliveryId" IS NULL) = ("retryApprovalId" IS NULL)),
  CONSTRAINT "notification_deliveries_attempts" CHECK ("attemptCount" BETWEEN 0 AND 20),
  CONSTRAINT "notification_deliveries_lease" CHECK (("status" = 'SENDING') = ("leaseToken" IS NOT NULL) AND ("leaseToken" IS NULL) = ("leaseExpiresAt" IS NULL)),
  CONSTRAINT "notification_deliveries_suppressed" CHECK (("status" = 'SUPPRESSED') = ("suppressionReason" IS NOT NULL)),
  CONSTRAINT "notification_deliveries_message_id" CHECK ("emailMessageId" IS NULL OR ("channel" = 'EMAIL' AND "emailMessageId" ~ '^<[0-9a-f-]{36}\.[0-9]{1,2}@[a-z0-9.-]{3,100}>$')),
  CONSTRAINT "notification_deliveries_error" CHECK ("lastErrorCode" IS NULL OR "lastErrorCode" ~ '^[A-Z][A-Z0-9_]{2,47}$')
);
CREATE UNIQUE INDEX "notification_deliveries_message_channel_generation_key" ON "notification_deliveries" ("messageId", "channel", "generation");
CREATE UNIQUE INDEX "notification_deliveries_one_live" ON "notification_deliveries" ("messageId", "channel")
  WHERE "status" NOT IN ('FAILED', 'SUPPRESSED', 'CANCELLED');
CREATE INDEX "notification_deliveries_due_idx" ON "notification_deliveries" ("nextAttemptAt", "id") WHERE "status" IN ('QUEUED', 'RETRYING');
CREATE INDEX "notification_deliveries_lease_idx" ON "notification_deliveries" ("leaseExpiresAt") WHERE "status" = 'SENDING';
CREATE INDEX "notification_deliveries_status_idx" ON "notification_deliveries" ("status", "channel", "updatedAt");
ALTER TABLE "notification_deliveries"
  ADD CONSTRAINT "notification_deliveries_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "notification_messages"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_deliveries_retryOfDeliveryId_fkey" FOREIGN KEY ("retryOfDeliveryId") REFERENCES "notification_deliveries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "notification_deliveries_retryApprovalId_fkey" FOREIGN KEY ("retryApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX "notification_deliveries_retryApprovalId_key" ON "notification_deliveries" ("retryApprovalId");

CREATE FUNCTION "notification_deliveries_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prev RECORD;
  ok BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'deliveries are never deleted' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."insertTxid" <> ((pg_current_xact_id())::text)::bigint THEN RAISE EXCEPTION 'insertTxid is set by the database' USING ERRCODE = '23514'; END IF;
    IF NEW."status" NOT IN ('QUEUED', 'DELIVERED', 'SUPPRESSED') OR NEW."attemptCount" <> 0 OR NEW."leaseToken" IS NOT NULL
       OR NEW."acceptedAt" IS NOT NULL OR NEW."readAt" IS NOT NULL OR NEW."failedAt" IS NOT NULL OR NEW."cancelledAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a delivery starts QUEUED (in-app: DELIVERED at once; or SUPPRESSED when ineligible) with no attempts' USING ERRCODE = '23514';
    END IF;
    IF NEW."status" = 'DELIVERED' AND (NEW."channel" <> 'IN_APP' OR NEW."deliveredAt" IS NULL) THEN
      RAISE EXCEPTION 'only an in-app delivery is DELIVERED on insert (with deliveredAt)' USING ERRCODE = '23514';
    END IF;
    IF NEW."retryOfDeliveryId" IS NOT NULL THEN
      SELECT * INTO prev FROM "notification_deliveries" WHERE "id" = NEW."retryOfDeliveryId";
      IF prev."id" IS NULL OR prev."status" <> 'FAILED' OR prev."messageId" <> NEW."messageId" OR prev."channel" <> NEW."channel" OR NEW."generation" <> prev."generation" + 1 THEN
        RAISE EXCEPTION 'DELIVERY_NOT_RETRYABLE: a retry is a new generation of a FAILED delivery of the same message and channel' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."messageId" <> OLD."messageId" OR NEW."channel" <> OLD."channel" OR NEW."generation" <> OLD."generation"
     OR NEW."retryOfDeliveryId" IS DISTINCT FROM OLD."retryOfDeliveryId" OR NEW."retryApprovalId" IS DISTINCT FROM OLD."retryApprovalId"
     OR NEW."queuedAt" <> OLD."queuedAt" OR NEW."insertTxid" <> OLD."insertTxid" THEN
    RAISE EXCEPTION 'delivery identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD."emailMessageId" IS NOT NULL AND NEW."emailMessageId" IS DISTINCT FROM OLD."emailMessageId" THEN
    RAISE EXCEPTION 'the Message-ID of a delivery is stable once assigned' USING ERRCODE = '55000';
  END IF;
  IF NEW."attemptCount" < OLD."attemptCount" THEN RAISE EXCEPTION 'attempt counts never decrease' USING ERRCODE = '23514'; END IF;
  ok := (OLD."status" = NEW."status" AND OLD."status" IN ('QUEUED', 'RETRYING'))
     -- lease renewal (the worker's pre-send fence): same lease token and attempt, expiry never moves backwards
     OR (OLD."status" = 'SENDING' AND NEW."status" = 'SENDING' AND NEW."leaseToken" IS NOT DISTINCT FROM OLD."leaseToken" AND NEW."leaseToken" IS NOT NULL
         AND NEW."attemptCount" = OLD."attemptCount" AND NEW."leaseExpiresAt" >= OLD."leaseExpiresAt")
     OR (OLD."status" = 'QUEUED' AND NEW."status" IN ('SENDING', 'DELIVERED', 'SUPPRESSED', 'CANCELLED'))
     OR (OLD."status" = 'SENDING' AND NEW."status" IN ('ACCEPTED', 'RETRYING', 'FAILED', 'UNCERTAIN', 'SUPPRESSED'))
     OR (OLD."status" = 'RETRYING' AND NEW."status" IN ('SENDING', 'FAILED', 'SUPPRESSED', 'CANCELLED'))
     OR (OLD."status" = 'DELIVERED' AND NEW."status" = 'READ');
  IF NOT ok THEN
    RAISE EXCEPTION 'delivery status % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'SENDING' AND OLD."status" <> 'SENDING' AND NEW."attemptCount" <> OLD."attemptCount" + 1 THEN
    RAISE EXCEPTION 'every claim counts one attempt' USING ERRCODE = '23514';
  END IF;
  IF OLD."status" = 'SENDING' AND NEW."status" <> 'SENDING' AND NEW."attemptCount" <> OLD."attemptCount" THEN
    RAISE EXCEPTION 'finishing an attempt does not change the attempt count' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'READ' AND NEW."readAt" IS NULL THEN RAISE EXCEPTION 'READ needs readAt' USING ERRCODE = '23514'; END IF;
  IF NEW."status" = 'ACCEPTED' AND NEW."acceptedAt" IS NULL THEN RAISE EXCEPTION 'ACCEPTED needs acceptedAt' USING ERRCODE = '23514'; END IF;
  IF NEW."status" = 'DELIVERED' AND NEW."deliveredAt" IS NULL THEN RAISE EXCEPTION 'DELIVERED needs deliveredAt' USING ERRCODE = '23514'; END IF;
  IF NEW."status" = 'FAILED' AND NEW."failedAt" IS NULL THEN RAISE EXCEPTION 'FAILED needs failedAt' USING ERRCODE = '23514'; END IF;
  IF NEW."status" = 'CANCELLED' AND NEW."cancelledAt" IS NULL THEN RAISE EXCEPTION 'CANCELLED needs cancelledAt' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_deliveries_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_deliveries" FOR EACH ROW EXECUTE FUNCTION "notification_deliveries_integrity"();
CREATE TRIGGER "notification_deliveries_no_truncate" BEFORE TRUNCATE ON "notification_deliveries" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

CREATE TABLE "notification_delivery_attempts" (
  "id"          UUID           NOT NULL,
  "deliveryId"  UUID           NOT NULL,
  "attemptNo"   INTEGER        NOT NULL,
  "leaseToken"  UUID           NOT NULL,
  "workerRunId" VARCHAR(64)    NOT NULL,
  "startedAt"   TIMESTAMPTZ(3) NOT NULL,
  "finishedAt"  TIMESTAMPTZ(3),
  "outcome"     VARCHAR(20),
  "errorCode"   VARCHAR(48),
  CONSTRAINT "notification_delivery_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_delivery_attempts_no" CHECK ("attemptNo" BETWEEN 1 AND 20),
  CONSTRAINT "notification_delivery_attempts_outcome" CHECK ("outcome" IS NULL OR "outcome" IN ('ACCEPTED', 'TRANSIENT_FAILURE', 'PERMANENT_FAILURE', 'UNCERTAIN', 'SUPPRESSED')),
  CONSTRAINT "notification_delivery_attempts_finished" CHECK (("outcome" IS NULL) = ("finishedAt" IS NULL)),
  CONSTRAINT "notification_delivery_attempts_error" CHECK ("errorCode" IS NULL OR "errorCode" ~ '^[A-Z][A-Z0-9_]{2,47}$'),
  CONSTRAINT "notification_delivery_attempts_run" CHECK ("workerRunId" ~ '^[A-Za-z0-9._:-]{1,64}$')
);
CREATE UNIQUE INDEX "notification_delivery_attempts_delivery_no_key" ON "notification_delivery_attempts" ("deliveryId", "attemptNo");
ALTER TABLE "notification_delivery_attempts"
  ADD CONSTRAINT "notification_delivery_attempts_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "notification_deliveries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE FUNCTION "notification_delivery_attempts_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'delivery attempts are append-only' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO d FROM "notification_deliveries" WHERE "id" = NEW."deliveryId";
    IF d."id" IS NULL OR d."status" <> 'SENDING' OR d."leaseToken" <> NEW."leaseToken" OR d."attemptCount" <> NEW."attemptNo" OR NEW."outcome" IS NOT NULL THEN
      RAISE EXCEPTION 'an attempt is recorded for the claimed (SENDING) delivery under its lease, before any I/O' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."outcome" IS NOT NULL OR (to_jsonb(NEW) - ARRAY['finishedAt', 'outcome', 'errorCode']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['finishedAt', 'outcome', 'errorCode']) THEN
    RAISE EXCEPTION 'an attempt records its outcome exactly once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "notification_delivery_attempts_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "notification_delivery_attempts" FOR EACH ROW EXECUTE FUNCTION "notification_delivery_attempts_integrity"();
CREATE TRIGGER "notification_delivery_attempts_no_truncate" BEFORE TRUNCATE ON "notification_delivery_attempts" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 5. Marketing consent (append-only; D-37 unresolved: no capture path exists, so nobody is opted in) ─────────
CREATE TABLE "marketing_consent_events" (
  "id"        UUID           NOT NULL,
  "userId"    UUID           NOT NULL,
  "status"    VARCHAR(10)    NOT NULL,
  "source"    VARCHAR(24)    NOT NULL,
  "messageId" UUID,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "marketing_consent_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "marketing_consent_events_status" CHECK ("status" IN ('GRANTED', 'WITHDRAWN')),
  CONSTRAINT "marketing_consent_events_source" CHECK ("source" IN ('UNSUBSCRIBE_LINK', 'INVESTOR_SETTINGS', 'STAFF_RECORDED'))
);
CREATE INDEX "marketing_consent_events_user_idx" ON "marketing_consent_events" ("userId", "createdAt");
ALTER TABLE "marketing_consent_events"
  ADD CONSTRAINT "marketing_consent_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "marketing_consent_events_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "notification_messages"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TRIGGER "marketing_consent_events_append_only" BEFORE UPDATE OR DELETE ON "marketing_consent_events" FOR EACH ROW EXECUTE FUNCTION "admin_reject_mutation"();
CREATE TRIGGER "marketing_consent_events_no_truncate" BEFORE TRUNCATE ON "marketing_consent_events" FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 6. Seed: system event templates (PROVISIONAL wording, DRAFT — nothing is sent until an independent approval) ─
INSERT INTO "notification_templates" ("id", "templateKey", "name", "category", "audience", "eventType") VALUES
  ('a7000000-0000-4000-8000-000000000001', 'staff.approval-requested', 'Approval requested (staff)', 'INTERNAL', 'STAFF', 'APPROVAL_REQUESTED'),
  ('a7000000-0000-4000-8000-000000000002', 'staff.approval-decided', 'Your request was decided (staff)', 'INTERNAL', 'STAFF', 'APPROVAL_DECIDED'),
  ('a7000000-0000-4000-8000-000000000003', 'staff.reconciliation-exceptions', 'Statement exceptions (staff)', 'INTERNAL', 'STAFF', 'RECONCILIATION_EXCEPTIONS'),
  ('a7000000-0000-4000-8000-000000000011', 'investor.account-activated', 'Account activated', 'TRANSACTIONAL', 'INVESTOR', 'ACCOUNT_ACTIVATED'),
  ('a7000000-0000-4000-8000-000000000012', 'investor.account-suspended', 'Account suspended', 'TRANSACTIONAL', 'INVESTOR', 'ACCOUNT_SUSPENDED'),
  ('a7000000-0000-4000-8000-000000000013', 'investor.account-closed', 'Account closed', 'TRANSACTIONAL', 'INVESTOR', 'ACCOUNT_CLOSED'),
  ('a7000000-0000-4000-8000-000000000014', 'investor.bank-details-changed', 'Bank details changed', 'SECURITY', 'INVESTOR', 'BANK_DETAILS_CHANGED'),
  ('a7000000-0000-4000-8000-000000000021', 'investor.deposit-posted', 'Deposit received', 'TRANSACTIONAL', 'INVESTOR', 'DEPOSIT_POSTED'),
  ('a7000000-0000-4000-8000-000000000022', 'investor.withdrawal-paid', 'Withdrawal paid', 'TRANSACTIONAL', 'INVESTOR', 'WITHDRAWAL_PAID'),
  ('a7000000-0000-4000-8000-000000000023', 'investor.investment-booked', 'Investment booked', 'TRANSACTIONAL', 'INVESTOR', 'INVESTMENT_BOOKED'),
  ('a7000000-0000-4000-8000-000000000024', 'investor.maturity-settled', 'Maturity settled', 'TRANSACTIONAL', 'INVESTOR', 'MATURITY_SETTLED'),
  ('a7000000-0000-4000-8000-000000000025', 'investor.redemption-settled', 'Redemption settled', 'TRANSACTIONAL', 'INVESTOR', 'REDEMPTION_SETTLED'),
  ('a7000000-0000-4000-8000-000000000026', 'investor.rollover-settled', 'Rollover completed', 'TRANSACTIONAL', 'INVESTOR', 'ROLLOVER_SETTLED'),
  ('a7000000-0000-4000-8000-000000000027', 'investor.interest-paid', 'Interest paid', 'TRANSACTIONAL', 'INVESTOR', 'INTEREST_PAID');

INSERT INTO "notification_template_versions" ("id", "templateId", "versionNo", "channels", "subject", "bodyText", "inAppTitle", "inAppBody", "variables", "contentHash") VALUES
  ('a7000000-0000-4000-8001-000000000001', 'a7000000-0000-4000-8000-000000000001', 1, ARRAY['IN_APP'], NULL, NULL,
   'Approval requested', 'A request ({{actionLabel}}) is waiting for an independent decision in the Approval Center.', ARRAY['actionLabel'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000002', 'a7000000-0000-4000-8000-000000000002', 1, ARRAY['IN_APP'], NULL, NULL,
   'Your request was decided', 'Your request ({{actionLabel}}) was {{decision}}.', ARRAY['actionLabel', 'decision'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000003', 'a7000000-0000-4000-8000-000000000003', 1, ARRAY['IN_APP'], NULL, NULL,
   'Statement exceptions to review', 'Statement {{statementReference}} was imported with {{exceptionCount}} line(s) needing review.', ARRAY['statementReference', 'exceptionCount'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000011', 'a7000000-0000-4000-8000-000000000011', 1, ARRAY['IN_APP', 'EMAIL'], 'Your Starfetch account is active',
   'Your investment account {{accountReference}} is now active.', 'Account active', 'Your investment account {{accountReference}} is now active.', ARRAY['accountReference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000012', 'a7000000-0000-4000-8000-000000000012', 1, ARRAY['IN_APP', 'EMAIL'], 'Your Starfetch account has been suspended',
   'Your investment account {{accountReference}} has been suspended. Please contact support.', 'Account suspended', 'Your investment account {{accountReference}} has been suspended. Please contact support.', ARRAY['accountReference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000013', 'a7000000-0000-4000-8000-000000000013', 1, ARRAY['IN_APP', 'EMAIL'], 'Your Starfetch account has been closed',
   'Your investment account {{accountReference}} has been closed.', 'Account closed', 'Your investment account {{accountReference}} has been closed.', ARRAY['accountReference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000014', 'a7000000-0000-4000-8000-000000000014', 1, ARRAY['IN_APP', 'EMAIL'], 'Your payout bank details were changed',
   'The payout bank details of account {{accountReference}} were changed. If you did not request this, contact support immediately.', 'Bank details changed',
   'The payout bank details of account {{accountReference}} were changed. If you did not request this, contact support immediately.', ARRAY['accountReference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000021', 'a7000000-0000-4000-8000-000000000021', 1, ARRAY['IN_APP', 'EMAIL'], 'Deposit received',
   'We received your deposit of {{amount}} ({{reference}}) into account {{accountReference}}.', 'Deposit received', 'Your deposit of {{amount}} ({{reference}}) was posted to account {{accountReference}}.', ARRAY['amount', 'reference', 'accountReference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000022', 'a7000000-0000-4000-8000-000000000022', 1, ARRAY['IN_APP', 'EMAIL'], 'Withdrawal paid',
   'Your withdrawal of {{amount}} ({{reference}}) from account {{accountReference}} was paid.', 'Withdrawal paid', 'Your withdrawal of {{amount}} ({{reference}}) was paid.', ARRAY['amount', 'reference', 'accountReference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000023', 'a7000000-0000-4000-8000-000000000023', 1, ARRAY['IN_APP', 'EMAIL'], 'Investment booked',
   'Your investment {{reference}} of {{amount}} was booked.', 'Investment booked', 'Your investment {{reference}} of {{amount}} was booked.', ARRAY['amount', 'reference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000024', 'a7000000-0000-4000-8000-000000000024', 1, ARRAY['IN_APP', 'EMAIL'], 'Investment matured',
   'Your investment {{reference}} matured. {{amount}} was credited to your cash balance.', 'Investment matured', 'Your investment {{reference}} matured; {{amount}} was credited.', ARRAY['amount', 'reference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000025', 'a7000000-0000-4000-8000-000000000025', 1, ARRAY['IN_APP', 'EMAIL'], 'Redemption settled',
   'Your redemption from investment {{reference}} was settled. {{amount}} was credited to your cash balance.', 'Redemption settled', 'Redemption from {{reference}} settled; {{amount}} was credited.', ARRAY['amount', 'reference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000026', 'a7000000-0000-4000-8000-000000000026', 1, ARRAY['IN_APP', 'EMAIL'], 'Rollover completed',
   'Your investment {{reference}} was rolled over.', 'Rollover completed', 'Your investment {{reference}} was rolled over.', ARRAY['reference'], repeat('0', 64)),
  ('a7000000-0000-4000-8001-000000000027', 'a7000000-0000-4000-8000-000000000027', 1, ARRAY['IN_APP', 'EMAIL'], 'Interest paid',
   'Interest of {{amount}} on investment {{reference}} was credited to your cash balance.', 'Interest paid', 'Interest of {{amount}} on {{reference}} was credited.', ARRAY['amount', 'reference'], repeat('0', 64));

-- ── 7. Approval engine: A7 actions and targets (same table, same guards, wider whitelists) ─────────────────────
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
  'NOTIFICATION_TEMPLATE_APPROVE', 'NOTIFICATION_SEND', 'CAMPAIGN_APPROVE', 'NOTIFICATION_RETRY', 'NOTIFICATION_SETTINGS_CHANGE'));
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_type";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_type" CHECK ("targetType" IN (
  'staff_account', 'staff_role', 'investor_user', 'investment_account', 'account_quarantine',
  'product', 'investment', 'investment_maturity', 'investment_interest_period', 'financial_transaction', 'reconciliation_item', 'ledger_currency',
  'notification_template_version', 'notification_request', 'notification_delivery', 'notification_settings'));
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
  OR ("action" = 'NOTIFICATION_SETTINGS_CHANGE' AND "targetType" = 'notification_settings' AND "targetStaffId" IS NULL AND "targetId" = 'global'));

-- ── 8. Fail-closed evidence placeholders (replaced by docs/admin/sql/ADMIN_A7_AUTHZ_GUARDS.sql) ────────────────
CREATE FUNCTION "admin_a7_authz_guard_pending"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AUTHZ_GUARD_NOT_INSTALLED: % writes are refused until the key-custody A7 guards are installed (ADMIN_A7_AUTHZ_GUARDS.sql)', TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_templates" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_template_versions" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_requests" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "notification_request_versions" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "notification_settings_versions" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "notification_events" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "notification_messages" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_deliveries" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "notification_delivery_attempts" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "marketing_consent_events" FOR EACH ROW EXECUTE FUNCTION "admin_a7_authz_guard_pending"();
