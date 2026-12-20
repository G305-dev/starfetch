-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════
-- Migration 30 — Admin A4/A5 operational closeout (ADDITIVE; migrations 1–29 unchanged):
--   1. a4a5_release_decisions: the single, immutable, versioned release decision record (owner-written only).
--   2. WHT payable (2310) remittance: batches, allocations to source 2310 credits, posting only after a verified bank
--      debit (DR 2310 / CR the approved clearing account), compensating correction (mirror journal) after posting.
--   3. Bank reference reuse guarded across settlement, statement reconciliation and remittance.
--   4. Approval engine: four WHT actions on target `wht_remittance_batch`; AUTHORIZE and CORRECTION are three-person.
-- Nothing here activates anything: the A5 flag stays off, the new tables are guarded by fail-closed placeholders until
-- docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql (m30 section) runs, and every WHT action is policy-blocked (POL-16/POL-26 PENDING).
-- ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════

-- ── 1. Release decision record (insert-only; written only by the database owner through the reviewed script
--       docs/admin/sql/ADMIN_A4A5_RELEASE_DECISION_RECORD.sql; the runtime can only read it) ─────────────────────
CREATE TABLE "a4a5_release_decisions" (
  "id"                   UUID           NOT NULL,
  "decisionKey"          VARCHAR(16)    NOT NULL,
  "effectiveVersion"     INTEGER        NOT NULL,
  "supersedesDecisionId" UUID,
  "approvedValue"        JSONB          NOT NULL,
  "approvedValueSha256"  CHAR(64)       NOT NULL,
  "approverName"         VARCHAR(200)   NOT NULL,
  "approverRole"         VARCHAR(200)   NOT NULL,
  "decidedOn"            DATE           NOT NULL,
  "scope"                VARCHAR(2000)  NOT NULL,
  "evidenceReference"    VARCHAR(500)   NOT NULL,
  "evidenceSha256"       CHAR(64)       NOT NULL,
  "contentHash"          CHAR(64)       NOT NULL,
  "recordedBy"           VARCHAR(128)   NOT NULL DEFAULT session_user,
  "recordedAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "a4a5_release_decisions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "a4a5_release_decisions_key" CHECK ("decisionKey" ~ '^(POL-[0-9]{2}|RELEASE)$'),
  CONSTRAINT "a4a5_release_decisions_version" CHECK ("effectiveVersion" >= 1),
  CONSTRAINT "a4a5_release_decisions_value" CHECK (jsonb_typeof("approvedValue") = 'object'),
  CONSTRAINT "a4a5_release_decisions_hashes" CHECK ("approvedValueSha256" ~ '^[0-9a-f]{64}$' AND "evidenceSha256" ~ '^[0-9a-f]{64}$' AND "contentHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "a4a5_release_decisions_text" CHECK (char_length(btrim("approverName")) >= 2 AND char_length(btrim("approverRole")) >= 2
                                                   AND char_length(btrim("scope")) >= 8 AND char_length(btrim("evidenceReference")) >= 4)
);
CREATE UNIQUE INDEX "a4a5_release_decisions_key_version_key" ON "a4a5_release_decisions" ("decisionKey", "effectiveVersion");
CREATE UNIQUE INDEX "a4a5_release_decisions_supersedes_key" ON "a4a5_release_decisions" ("supersedesDecisionId");
ALTER TABLE "a4a5_release_decisions"
  ADD CONSTRAINT "a4a5_release_decisions_supersedes_fkey" FOREIGN KEY ("supersedesDecisionId") REFERENCES "a4a5_release_decisions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Canonical hashes (the application re-computes them on every read: a tampered row is refused, never trusted).
-- Schema-qualified: the custody reconciliation calls them under search_path = pg_catalog.
CREATE FUNCTION "a4a5_release_value_sha256"(p_value JSONB) RETURNS TEXT LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to(p_value::text, 'UTF8')), 'hex')
$$;
CREATE FUNCTION "a4a5_release_content_hash"(d public."a4a5_release_decisions") RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws('|', 'starfetch.a4a5.release-decision.v1', d."decisionKey", d."effectiveVersion",
                coalesce(d."supersedesDecisionId"::text, ''), public."a4a5_release_value_sha256"(d."approvedValue"), d."approverName", d."approverRole",
                to_char(d."decidedOn", 'YYYY-MM-DD'), d."scope", d."evidenceReference", d."evidenceSha256"), 'UTF8')), 'hex')
$$;

CREATE FUNCTION "a4a5_release_decisions_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prev RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'RELEASE_DECISION_IMMUTABLE: release decisions are insert-only; record a superseding version instead' USING ERRCODE = '55000';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('a4a5_release_decisions:' || NEW."decisionKey"));
  SELECT * INTO prev FROM "a4a5_release_decisions" WHERE "decisionKey" = NEW."decisionKey" ORDER BY "effectiveVersion" DESC LIMIT 1;
  IF prev."id" IS NULL THEN
    IF NEW."effectiveVersion" <> 1 OR NEW."supersedesDecisionId" IS NOT NULL THEN
      RAISE EXCEPTION 'RELEASE_DECISION_SEQUENCE: the first decision for % is version 1 and supersedes nothing', NEW."decisionKey" USING ERRCODE = '23514';
    END IF;
  ELSIF NEW."effectiveVersion" <> prev."effectiveVersion" + 1 OR NEW."supersedesDecisionId" IS DISTINCT FROM prev."id" THEN
    RAISE EXCEPTION 'RELEASE_DECISION_SEQUENCE: % version % must supersede version % exactly', NEW."decisionKey", NEW."effectiveVersion", prev."effectiveVersion" USING ERRCODE = '23514';
  END IF;
  IF NEW."decidedOn" > CURRENT_DATE THEN
    RAISE EXCEPTION 'RELEASE_DECISION_DATE: a decision cannot be dated in the future' USING ERRCODE = '23514';
  END IF;
  NEW."recordedBy" := session_user;
  NEW."recordedAt" := CURRENT_TIMESTAMP;
  NEW."approvedValueSha256" := "a4a5_release_value_sha256"(NEW."approvedValue");
  NEW."contentHash" := "a4a5_release_content_hash"(NEW);
  RETURN NEW;
END;
$$;
CREATE TRIGGER "a4a5_release_decisions_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "a4a5_release_decisions"
  FOR EACH ROW EXECUTE FUNCTION "a4a5_release_decisions_integrity"();
CREATE TRIGGER "a4a5_release_decisions_no_truncate" BEFORE TRUNCATE ON "a4a5_release_decisions"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- ── 2. WHT remittance batches (guarded; versioned) ────────────────────────────────────────────────────────────
CREATE TABLE "wht_remittance_batches" (
  "id"                    UUID           NOT NULL,
  "batchReference"        VARCHAR(16)    NOT NULL,
  "currency"              CHAR(3)        NOT NULL,
  "authorityCode"         VARCHAR(40)    NOT NULL,
  "periodStart"           DATE           NOT NULL,
  "periodEnd"             DATE           NOT NULL,
  "amountMinor"           BIGINT         NOT NULL,
  "allocationCount"       INTEGER        NOT NULL,
  "scheduleHash"          CHAR(64)       NOT NULL,
  "whtPolicyCode"         VARCHAR(40)    NOT NULL,
  "policyBasis"           VARCHAR(24)    NOT NULL,
  "releaseDecisionId"     UUID,
  "clearingAccountCode"   VARCHAR(8)     NOT NULL,
  "status"                VARCHAR(12)    NOT NULL,
  "version"               INTEGER        NOT NULL DEFAULT 1,
  "preparedByStaffId"     UUID           NOT NULL,
  "preparedSessionId"     UUID           NOT NULL,
  "createdTxid"           BIGINT         NOT NULL,
  "authorizeApprovalId"   UUID,
  "authorizedAt"          TIMESTAMPTZ(3),
  "settleApprovalId"      UUID,
  "settledAt"             TIMESTAMPTZ(3),
  "failureCode"           VARCHAR(32),
  "statementLineId"       UUID,
  "referenceKeyId"        VARCHAR(64),
  "referenceDigest"       CHAR(64),
  "referenceMasked"       VARCHAR(24),
  "valueDate"             DATE,
  "evidenceReference"     VARCHAR(200),
  "journalId"             UUID,
  "cancelApprovalId"      UUID,
  "cancelReasonCode"      VARCHAR(32),
  "cancelledAt"           TIMESTAMPTZ(3),
  "correctionApprovalId"  UUID,
  "correctionReasonCode"  VARCHAR(32),
  "correctionJournalId"   UUID,
  "correctedAt"           TIMESTAMPTZ(3),
  "createdAt"             TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMPTZ(3) NOT NULL,
  "authzEvidence"         TEXT,
  CONSTRAINT "wht_remittance_batches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "wht_remittance_batches_reference" CHECK ("batchReference" ~ '^SFW-[0-9A-HJKMNP-TV-Z]{10}$'),
  CONSTRAINT "wht_remittance_batches_status" CHECK ("status" IN ('DRAFT', 'AUTHORIZED', 'POSTED', 'FAILED', 'CANCELLED', 'CORRECTED')),
  CONSTRAINT "wht_remittance_batches_period" CHECK ("periodStart" <= "periodEnd"),
  CONSTRAINT "wht_remittance_batches_amount" CHECK ("amountMinor" BETWEEN 1 AND 999999999999999 AND "allocationCount" BETWEEN 1 AND 10000),
  CONSTRAINT "wht_remittance_batches_hash" CHECK ("scheduleHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "wht_remittance_batches_authority" CHECK ("authorityCode" ~ '^[A-Z0-9][A-Z0-9_-]{1,39}$'),
  CONSTRAINT "wht_remittance_batches_basis" CHECK (("policyBasis" = 'RELEASE_DECISION') = ("releaseDecisionId" IS NOT NULL)
                                                    AND "policyBasis" IN ('RELEASE_DECISION', 'SYNTHETIC_TEST_ONLY')),
  CONSTRAINT "wht_remittance_batches_version" CHECK ("version" >= 1),
  CONSTRAINT "wht_remittance_batches_authorized" CHECK (("status" IN ('AUTHORIZED', 'POSTED', 'FAILED', 'CORRECTED')) <= ("authorizeApprovalId" IS NOT NULL AND "authorizedAt" IS NOT NULL)),
  CONSTRAINT "wht_remittance_batches_settled" CHECK (("status" IN ('POSTED', 'FAILED', 'CORRECTED')) = ("settleApprovalId" IS NOT NULL AND "settledAt" IS NOT NULL)),
  CONSTRAINT "wht_remittance_batches_posted" CHECK (("status" IN ('POSTED', 'CORRECTED')) = ("journalId" IS NOT NULL AND "statementLineId" IS NOT NULL AND "referenceDigest" IS NOT NULL
                                                    AND "referenceKeyId" IS NOT NULL AND "referenceMasked" IS NOT NULL AND "valueDate" IS NOT NULL AND "evidenceReference" IS NOT NULL)),
  CONSTRAINT "wht_remittance_batches_failed" CHECK (("status" = 'FAILED') = ("failureCode" IS NOT NULL)),
  CONSTRAINT "wht_remittance_batches_failure_code" CHECK ("failureCode" IS NULL OR "failureCode" IN ('BANK_DEBIT_NOT_FOUND', 'PAYMENT_RETURNED', 'PAYMENT_REJECTED', 'OTHER')),
  CONSTRAINT "wht_remittance_batches_cancelled" CHECK (("status" = 'CANCELLED') = ("cancelApprovalId" IS NOT NULL AND "cancelledAt" IS NOT NULL AND "cancelReasonCode" IS NOT NULL)),
  CONSTRAINT "wht_remittance_batches_cancel_code" CHECK ("cancelReasonCode" IS NULL OR "cancelReasonCode" IN ('SCHEDULE_ERROR', 'POLICY_CHANGED', 'DUPLICATE_BATCH', 'OTHER')),
  CONSTRAINT "wht_remittance_batches_corrected" CHECK (("status" = 'CORRECTED') = ("correctionApprovalId" IS NOT NULL AND "correctionJournalId" IS NOT NULL
                                                       AND "correctedAt" IS NOT NULL AND "correctionReasonCode" IS NOT NULL)),
  CONSTRAINT "wht_remittance_batches_correction_code" CHECK ("correctionReasonCode" IS NULL OR "correctionReasonCode" IN ('PAYMENT_RETURNED_BY_BANK', 'REMITTED_IN_ERROR', 'AMOUNT_ERROR', 'OTHER')),
  CONSTRAINT "wht_remittance_batches_digest" CHECK ("referenceDigest" IS NULL OR "referenceDigest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "wht_remittance_batches_key_id" CHECK ("referenceKeyId" IS NULL OR "referenceKeyId" ~ '^[A-Za-z0-9._-]{1,64}$'),
  CONSTRAINT "wht_remittance_batches_masked" CHECK ("referenceMasked" IS NULL OR "referenceMasked" ~ '^\*+[A-Za-z0-9]{1,4}$')
);
CREATE UNIQUE INDEX "wht_remittance_batches_batchReference_key" ON "wht_remittance_batches" ("batchReference");
CREATE UNIQUE INDEX "wht_remittance_batches_journalId_key" ON "wht_remittance_batches" ("journalId");
CREATE UNIQUE INDEX "wht_remittance_batches_correctionJournalId_key" ON "wht_remittance_batches" ("correctionJournalId");
CREATE UNIQUE INDEX "wht_remittance_batches_posted_reference" ON "wht_remittance_batches" ("referenceKeyId", "referenceDigest") WHERE "referenceDigest" IS NOT NULL;
CREATE UNIQUE INDEX "wht_remittance_batches_posted_line" ON "wht_remittance_batches" ("statementLineId") WHERE "statementLineId" IS NOT NULL;
CREATE INDEX "wht_remittance_batches_currency_period_idx" ON "wht_remittance_batches" ("currency", "periodStart", "periodEnd");
ALTER TABLE "wht_remittance_batches"
  ADD CONSTRAINT "wht_remittance_batches_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_clearing_fkey" FOREIGN KEY ("clearingAccountCode") REFERENCES "ledger_accounts"("code") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_releaseDecisionId_fkey" FOREIGN KEY ("releaseDecisionId") REFERENCES "a4a5_release_decisions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_preparedByStaffId_fkey" FOREIGN KEY ("preparedByStaffId") REFERENCES "staff_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_preparedSessionId_fkey" FOREIGN KEY ("preparedSessionId") REFERENCES "staff_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_authorizeApprovalId_fkey" FOREIGN KEY ("authorizeApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_settleApprovalId_fkey" FOREIGN KEY ("settleApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_cancelApprovalId_fkey" FOREIGN KEY ("cancelApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_correctionApprovalId_fkey" FOREIGN KEY ("correctionApprovalId") REFERENCES "admin_approval_requests"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_statementLineId_fkey" FOREIGN KEY ("statementLineId") REFERENCES "bank_statement_lines"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_referenceKeyId_fkey" FOREIGN KEY ("referenceKeyId") REFERENCES "ledger_reference_keys"("keyId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_batches_correctionJournalId_fkey" FOREIGN KEY ("correctionJournalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ── 3. Allocations: each one is exactly one posted 2310 CREDIT line; at most one ACTIVE allocation per line ────────
CREATE TABLE "wht_remittance_allocations" (
  "id"                  UUID           NOT NULL,
  "batchId"             UUID           NOT NULL,
  "lineNo"              INTEGER        NOT NULL,
  "sourceJournalId"     UUID           NOT NULL,
  "sourceLineNo"        INTEGER        NOT NULL,
  "sourceType"          VARCHAR(24)    NOT NULL,
  "investmentId"        UUID           NOT NULL,
  "investmentAccountId" UUID           NOT NULL,
  "currency"            CHAR(3)        NOT NULL,
  "amountMinor"         BIGINT         NOT NULL,
  "whtPolicyCode"       VARCHAR(40)    NOT NULL,
  "whtRateBps"          INTEGER        NOT NULL,
  "taxableBaseMinor"    BIGINT         NOT NULL,
  "classification"      VARCHAR(32)    NOT NULL,
  "creditPostedOn"      DATE           NOT NULL,
  "active"              BOOLEAN        NOT NULL DEFAULT true,
  "releasedAt"          TIMESTAMPTZ(3),
  "releaseReason"       VARCHAR(12),
  "createdAt"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "wht_remittance_allocations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "wht_remittance_allocations_line" CHECK ("lineNo" BETWEEN 1 AND 10000 AND "sourceLineNo" BETWEEN 1 AND 20),
  CONSTRAINT "wht_remittance_allocations_amount" CHECK ("amountMinor" BETWEEN 1 AND 999999999999999 AND "taxableBaseMinor" >= "amountMinor" AND "whtRateBps" BETWEEN 1 AND 10000),
  CONSTRAINT "wht_remittance_allocations_source" CHECK ("sourceType" IN ('MATURITY_SETTLEMENT', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'INTEREST_PAYMENT')),
  CONSTRAINT "wht_remittance_allocations_class" CHECK ("classification" IN ('INTEREST_AT_MATURITY', 'INTEREST_ON_EARLY_REDEMPTION', 'INTEREST_ON_ROLLOVER', 'PERIODIC_INTEREST')),
  CONSTRAINT "wht_remittance_allocations_release" CHECK ("active" = ("releasedAt" IS NULL) AND "active" = ("releaseReason" IS NULL)
                                                         AND ("releaseReason" IS NULL OR "releaseReason" IN ('CANCELLED', 'FAILED', 'CORRECTED')))
);
CREATE UNIQUE INDEX "wht_remittance_allocations_batch_line_key" ON "wht_remittance_allocations" ("batchId", "lineNo");
CREATE UNIQUE INDEX "wht_remittance_allocations_active_source" ON "wht_remittance_allocations" ("sourceJournalId", "sourceLineNo") WHERE "active";
CREATE INDEX "wht_remittance_allocations_investment_idx" ON "wht_remittance_allocations" ("investmentId");
ALTER TABLE "wht_remittance_allocations"
  ADD CONSTRAINT "wht_remittance_allocations_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "wht_remittance_batches"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_allocations_sourceJournalId_fkey" FOREIGN KEY ("sourceJournalId") REFERENCES "ledger_journals"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_allocations_investmentId_fkey" FOREIGN KEY ("investmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_allocations_investmentAccountId_fkey" FOREIGN KEY ("investmentAccountId") REFERENCES "investment_accounts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "wht_remittance_allocations_currency_fkey" FOREIGN KEY ("currency") REFERENCES "ledger_currencies"("code") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Canonical schedule hash of a batch (allocation lines in lineNo order). The application computes the same bytes
-- (src/modules/admin/a4a5/wht.ts, whtScheduleHash) and the batch row pins it. Schema-qualified (custody reconciliation).
CREATE FUNCTION "wht_schedule_hash"(p_batch UUID) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(concat_ws('|', a."lineNo", a."sourceJournalId", a."sourceLineNo", a."sourceType", a."investmentId",
                       a."investmentAccountId", a."currency", a."amountMinor", a."whtPolicyCode", a."whtRateBps", a."taxableBaseMinor", a."classification",
                       to_char(a."creditPostedOn", 'YYYY-MM-DD')), E'\n' ORDER BY a."lineNo"), ''), 'UTF8')), 'hex')
    FROM public."wht_remittance_allocations" a WHERE a."batchId" = p_batch
$$;

CREATE FUNCTION "wht_remittance_allocations_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b RECORD; e RECORD; j RECORD; inv RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'WHT allocations are never deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Only the batch status trigger releases allocations (CANCELLED / FAILED / CORRECTED); nothing else may change.
    SELECT * INTO b FROM "wht_remittance_batches" WHERE "id" = OLD."batchId";
    IF pg_trigger_depth() < 2 OR NOT OLD."active" OR NEW."active" OR NEW."releaseReason" IS DISTINCT FROM b."status"
       OR (to_jsonb(NEW) - 'active' - 'releasedAt' - 'releaseReason') <> (to_jsonb(OLD) - 'active' - 'releasedAt' - 'releaseReason') THEN
      RAISE EXCEPTION 'WHT allocations are released only by their batch being cancelled, failed or corrected' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO b FROM "wht_remittance_batches" WHERE "id" = NEW."batchId" FOR SHARE;
  IF b."id" IS NULL OR b."status" <> 'DRAFT' OR b."createdTxid" <> pg_current_xact_id()::text::bigint THEN
    RAISE EXCEPTION 'WHT allocations are added only in the transaction that prepares their DRAFT batch' USING ERRCODE = '55000';
  END IF;
  IF NOT NEW."active" THEN
    RAISE EXCEPTION 'A new WHT allocation is active' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO e FROM "ledger_entries" WHERE "journalId" = NEW."sourceJournalId" AND "lineNo" = NEW."sourceLineNo";
  SELECT * INTO j FROM "ledger_journals" WHERE "id" = NEW."sourceJournalId";
  SELECT * INTO inv FROM "investments" WHERE "id" = NEW."investmentId";
  IF e."id" IS NULL OR e."ledgerAccountCode" <> '2310' OR e."direction" <> 'CREDIT' OR e."amountMinor" <> NEW."amountMinor"
     OR e."currency" <> NEW."currency" OR NEW."currency" <> b."currency" OR e."investmentId" IS DISTINCT FROM NEW."investmentId"
     OR j."sourceType" <> NEW."sourceType" OR (j."postedAt" AT TIME ZONE 'UTC')::date <> NEW."creditPostedOn"
     OR NEW."creditPostedOn" < b."periodStart" OR NEW."creditPostedOn" > b."periodEnd"
     OR inv."investmentAccountId" IS DISTINCT FROM NEW."investmentAccountId" THEN
    RAISE EXCEPTION 'WHT_SOURCE_MISMATCH: an allocation is exactly one posted 2310 credit of the batch currency and period, of its investment' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "wht_remittance_allocations_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "wht_remittance_allocations"
  FOR EACH ROW EXECUTE FUNCTION "wht_remittance_allocations_integrity"();
CREATE TRIGGER "wht_remittance_allocations_no_truncate" BEFORE TRUNCATE ON "wht_remittance_allocations"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- Batch integrity: insert as DRAFT; owned transitions only; immutable pinned content; bank-debit evidence; releases.
CREATE FUNCTION "wht_remittance_batches_integrity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l RECORD; q RECORD; act TEXT; ok BOOLEAN;
  pinned CONSTANT TEXT[] := ARRAY['id', 'batchReference', 'currency', 'authorityCode', 'periodStart', 'periodEnd', 'amountMinor', 'allocationCount',
                                  'scheduleHash', 'whtPolicyCode', 'policyBasis', 'releaseDecisionId', 'clearingAccountCode', 'preparedByStaffId',
                                  'preparedSessionId', 'createdTxid', 'createdAt'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'WHT remittance batches are never deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW."createdTxid" := pg_current_xact_id()::text::bigint;
    IF NEW."status" <> 'DRAFT' OR NEW."version" <> 1 OR NEW."authorizeApprovalId" IS NOT NULL OR NEW."settleApprovalId" IS NOT NULL
       OR NEW."cancelApprovalId" IS NOT NULL OR NEW."correctionApprovalId" IS NOT NULL OR NEW."journalId" IS NOT NULL THEN
      RAISE EXCEPTION 'A WHT remittance batch is prepared as a DRAFT' USING ERRCODE = '23514';
    END IF;
    IF NEW."periodEnd" >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date THEN
      RAISE EXCEPTION 'WHT_PERIOD_NOT_CLOSED: a remittance covers a closed period only' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "ledger_accounts" a WHERE a."code" = NEW."clearingAccountCode" AND a."class" = 'ASSET' AND NOT a."perInvestmentAccount") THEN
      RAISE EXCEPTION 'WHT_CLEARING_ACCOUNT_NOT_APPROVED: the clearing account must be a non-investor asset account' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF (SELECT bool_or((to_jsonb(NEW) -> k) IS DISTINCT FROM (to_jsonb(OLD) -> k)) FROM unnest(pinned) k) THEN
    RAISE EXCEPTION 'WHT_BATCH_IMMUTABLE: the pinned content of a remittance batch never changes' USING ERRCODE = '55000';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'A remittance batch change increments its version by one' USING ERRCODE = '23514';
  END IF;
  ok := (OLD."status", NEW."status") IN (('DRAFT', 'AUTHORIZED'), ('DRAFT', 'CANCELLED'), ('AUTHORIZED', 'CANCELLED'), ('AUTHORIZED', 'POSTED'),
                                         ('AUTHORIZED', 'FAILED'), ('POSTED', 'CORRECTED'));
  IF NOT ok THEN
    RAISE EXCEPTION 'WHT_BATCH_TRANSITION: % -> % is not allowed', OLD."status", NEW."status" USING ERRCODE = '23514';
  END IF;
  -- Each transition writes only its own columns, citing an APPROVED request of its own action on this batch.
  act := CASE NEW."status" WHEN 'AUTHORIZED' THEN 'WHT_REMITTANCE_AUTHORIZE' WHEN 'CANCELLED' THEN 'WHT_REMITTANCE_CANCEL'
                           WHEN 'CORRECTED' THEN 'WHT_REMITTANCE_CORRECTION' ELSE 'WHT_REMITTANCE_SETTLE' END;
  SELECT * INTO q FROM "admin_approval_requests" r
   WHERE r."id" = CASE NEW."status" WHEN 'AUTHORIZED' THEN NEW."authorizeApprovalId" WHEN 'CANCELLED' THEN NEW."cancelApprovalId"
                                    WHEN 'CORRECTED' THEN NEW."correctionApprovalId" ELSE NEW."settleApprovalId" END;
  IF q."id" IS NULL OR q."status" <> 'APPROVED' OR q."action" <> act OR q."targetType" <> 'wht_remittance_batch' OR q."targetId" <> NEW."id"::text THEN
    RAISE EXCEPTION 'A remittance batch transition cites the APPROVED request of its own action' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'AUTHORIZED' AND ((to_jsonb(NEW) - 'status' - 'version' - 'updatedAt' - 'authorizeApprovalId' - 'authorizedAt' - 'authzEvidence')
                                      <> (to_jsonb(OLD) - 'status' - 'version' - 'updatedAt' - 'authorizeApprovalId' - 'authorizedAt' - 'authzEvidence')) THEN
    RAISE EXCEPTION 'AUTHORIZE writes only its own columns' USING ERRCODE = '23514';
  ELSIF NEW."status" = 'CANCELLED' AND ((to_jsonb(NEW) - 'status' - 'version' - 'updatedAt' - 'cancelApprovalId' - 'cancelledAt' - 'cancelReasonCode' - 'authzEvidence')
                                        <> (to_jsonb(OLD) - 'status' - 'version' - 'updatedAt' - 'cancelApprovalId' - 'cancelledAt' - 'cancelReasonCode' - 'authzEvidence')) THEN
    RAISE EXCEPTION 'CANCEL writes only its own columns' USING ERRCODE = '23514';
  ELSIF NEW."status" = 'CORRECTED' AND ((to_jsonb(NEW) - 'status' - 'version' - 'updatedAt' - 'correctionApprovalId' - 'correctionJournalId' - 'correctedAt' - 'correctionReasonCode' - 'authzEvidence')
                                        <> (to_jsonb(OLD) - 'status' - 'version' - 'updatedAt' - 'correctionApprovalId' - 'correctionJournalId' - 'correctedAt' - 'correctionReasonCode' - 'authzEvidence')) THEN
    RAISE EXCEPTION 'CORRECTION writes only its own columns' USING ERRCODE = '23514';
  ELSIF NEW."status" IN ('POSTED', 'FAILED') AND ((to_jsonb(NEW) - 'status' - 'version' - 'updatedAt' - 'settleApprovalId' - 'settledAt' - 'failureCode' - 'statementLineId'
                                                    - 'referenceKeyId' - 'referenceDigest' - 'referenceMasked' - 'valueDate' - 'evidenceReference' - 'journalId' - 'authzEvidence')
                                                   <> (to_jsonb(OLD) - 'status' - 'version' - 'updatedAt' - 'settleApprovalId' - 'settledAt' - 'failureCode' - 'statementLineId'
                                                    - 'referenceKeyId' - 'referenceDigest' - 'referenceMasked' - 'valueDate' - 'evidenceReference' - 'journalId' - 'authzEvidence')) THEN
    RAISE EXCEPTION 'SETTLE writes only its own columns' USING ERRCODE = '23514';
  END IF;
  IF NEW."status" = 'POSTED' THEN
    -- A verified bank DEBIT of exactly this amount, currency and reference, never used by a settlement or a reconciliation match.
    SELECT * INTO l FROM "bank_statement_lines" WHERE "id" = NEW."statementLineId";
    IF l."id" IS NULL OR l."direction" <> 'DEBIT' OR l."amountMinor" <> NEW."amountMinor" OR l."currency" <> NEW."currency"
       OR l."referenceDigest" <> NEW."referenceDigest" OR l."referenceKeyId" <> NEW."referenceKeyId" OR l."valueDate" <> NEW."valueDate"
       OR l."duplicateOfLineId" IS NOT NULL THEN
      RAISE EXCEPTION 'WHT_BANK_DEBIT_MISMATCH: posting needs the verified bank debit of exactly this remittance' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM "financial_settlements" s WHERE s."outcome" = 'SETTLED'
                AND (s."statementLineId" = NEW."statementLineId" OR (s."referenceKeyId" = NEW."referenceKeyId" AND s."referenceDigest" = NEW."referenceDigest")))
       OR EXISTS (SELECT 1 FROM "reconciliation_items" r WHERE r."statementLineId" = NEW."statementLineId" AND r."status" = 'MATCHED') THEN
      RAISE EXCEPTION 'BANK_REFERENCE_ALREADY_USED: this bank reference or statement line already settled another movement' USING ERRCODE = '23514';
    END IF;
    IF "wht_schedule_hash"(NEW."id") <> NEW."scheduleHash" OR EXISTS (SELECT 1 FROM "wht_remittance_allocations" a WHERE a."batchId" = NEW."id" AND NOT a."active") THEN
      RAISE EXCEPTION 'WHT_SCHEDULE_STALE: the allocations no longer match the pinned schedule' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "wht_remittance_batches_integrity" BEFORE INSERT OR UPDATE OR DELETE ON "wht_remittance_batches"
  FOR EACH ROW EXECUTE FUNCTION "wht_remittance_batches_integrity"();
-- CANCELLED / FAILED / CORRECTED release the allocations AFTER the batch row changed (the allocation trigger then sees the
-- new batch status and accepts exactly releaseReason = status; nothing else can release an allocation).
CREATE FUNCTION "wht_remittance_batches_release"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "wht_remittance_allocations" SET "active" = false, "releasedAt" = CURRENT_TIMESTAMP, "releaseReason" = NEW."status"
   WHERE "batchId" = NEW."id" AND "active";
  RETURN NULL;
END;
$$;
CREATE TRIGGER "wht_remittance_batches_release" AFTER UPDATE ON "wht_remittance_batches"
  FOR EACH ROW WHEN (NEW."status" IN ('CANCELLED', 'FAILED', 'CORRECTED') AND OLD."status" IS DISTINCT FROM NEW."status")
  EXECUTE FUNCTION "wht_remittance_batches_release"();
CREATE TRIGGER "wht_remittance_batches_no_truncate" BEFORE TRUNCATE ON "wht_remittance_batches"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_reject_mutation"();

-- At COMMIT of the preparing transaction: the allocations add up to the batch exactly (count, amount, schedule hash).
CREATE FUNCTION "wht_remittance_batches_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b RECORD; n INT; s NUMERIC;
BEGIN
  SELECT * INTO b FROM "wht_remittance_batches" WHERE "id" = NEW."id";
  IF b."status" <> 'DRAFT' THEN RETURN NULL; END IF;
  SELECT count(*), coalesce(sum("amountMinor"), 0) INTO n, s FROM "wht_remittance_allocations" WHERE "batchId" = b."id";
  IF n <> b."allocationCount" OR s <> b."amountMinor" OR "wht_schedule_hash"(b."id") <> b."scheduleHash" THEN
    RAISE EXCEPTION 'WHT_SCHEDULE_MISMATCH: batch % allocations (%, %) differ from its pinned count, amount or schedule hash', b."batchReference", n, s USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "wht_remittance_batches_complete" AFTER INSERT ON "wht_remittance_batches"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "wht_remittance_batches_complete"();

-- ── 4. Bank reference reuse across settlement, reconciliation match and remittance (the other directions) ───────
CREATE FUNCTION "financial_settlements_wht_reference"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."outcome" = 'SETTLED' AND EXISTS (
       SELECT 1 FROM "wht_remittance_batches" b WHERE b."journalId" IS NOT NULL
          AND (b."statementLineId" = NEW."statementLineId" OR (b."referenceKeyId" = NEW."referenceKeyId" AND b."referenceDigest" = NEW."referenceDigest"))) THEN
    RAISE EXCEPTION 'BANK_REFERENCE_ALREADY_USED: this bank reference or statement line already evidences a WHT remittance' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "financial_settlements_wht_reference" BEFORE INSERT ON "financial_settlements"
  FOR EACH ROW EXECUTE FUNCTION "financial_settlements_wht_reference"();

CREATE FUNCTION "reconciliation_items_wht_reference"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = 'MATCHED' AND OLD."status" IS DISTINCT FROM 'MATCHED'
     AND EXISTS (SELECT 1 FROM "wht_remittance_batches" b WHERE b."statementLineId" = NEW."statementLineId" AND b."journalId" IS NOT NULL) THEN
    RAISE EXCEPTION 'BANK_REFERENCE_ALREADY_USED: this statement line evidences a WHT remittance' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "reconciliation_items_wht_reference" BEFORE UPDATE ON "reconciliation_items"
  FOR EACH ROW EXECUTE FUNCTION "reconciliation_items_wht_reference"();


-- ── 5. Journals: WHT_REMITTANCE / WHT_CORRECTION source types (the correction source type fits VARCHAR(24)) (journal check replaced: m27 body + 2 branches) ──
ALTER TABLE "ledger_journals" DROP CONSTRAINT "ledger_journals_source", DROP CONSTRAINT "ledger_journals_template";
ALTER TABLE "ledger_journals"
  ADD CONSTRAINT "ledger_journals_source" CHECK ("sourceType" IN ('FINANCIAL_TRANSACTION', 'INVESTMENT_BOOKING', 'MATURITY_SETTLEMENT', 'REVERSAL', 'ADJUSTMENT',
                                                                  'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'INTEREST_PAYMENT',
                                                                  'WHT_REMITTANCE', 'WHT_CORRECTION')),
  ADD CONSTRAINT "ledger_journals_template" CHECK (
       ("sourceType" = 'FINANCIAL_TRANSACTION' AND "postingTemplate" IN ('DEPOSIT_SETTLED', 'WITHDRAWAL_SETTLED'))
    OR ("sourceType" = 'INVESTMENT_BOOKING' AND "postingTemplate" = 'INVESTMENT_BOOKED')
    OR ("sourceType" = 'MATURITY_SETTLEMENT' AND "postingTemplate" = 'MATURITY_SETTLED')
    OR ("sourceType" = 'REVERSAL' AND "postingTemplate" = 'REVERSAL')
    OR ("sourceType" = 'ADJUSTMENT' AND "postingTemplate" = 'ADJUSTMENT')
    OR ("sourceType" = 'INVESTMENT_REDEMPTION' AND "postingTemplate" = 'REDEMPTION_SETTLED')
    OR ("sourceType" = 'INVESTMENT_ROLLOVER' AND "postingTemplate" = 'ROLLOVER_SETTLED')
    OR ("sourceType" = 'INTEREST_PAYMENT' AND "postingTemplate" = 'INTEREST_PAYMENT_SETTLED')
    OR ("sourceType" = 'WHT_REMITTANCE' AND "postingTemplate" = 'WHT_REMITTANCE_POSTED')
    OR ("sourceType" = 'WHT_CORRECTION' AND "postingTemplate" = 'WHT_REMITTANCE_CORRECTED'));

CREATE OR REPLACE FUNCTION "ledger_journal_check"(p_journal UUID) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  j RECORD;
  n INT; d NUMERIC; c NUMERIC; accts INT;
  shape TEXT;
  acct UUID;
  src_amount BIGINT; src_account UUID;
  m RECORD; r RECORD; x RECORD;
BEGIN
  SELECT * INTO j FROM "ledger_journals" WHERE "id" = p_journal;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT count(*), coalesce(sum("amountMinor") FILTER (WHERE "direction" = 'DEBIT'), 0), coalesce(sum("amountMinor") FILTER (WHERE "direction" = 'CREDIT'), 0),
         count(DISTINCT "investmentAccountId"), max("investmentAccountId"::text)::uuid
    INTO n, d, c, accts, acct FROM "ledger_entries" WHERE "journalId" = p_journal;
  IF n < 2 OR d <> c THEN
    RAISE EXCEPTION 'LEDGER_UNBALANCED: journal % has % entries, debits % and credits %', j."journalReference", n, d, c USING ERRCODE = '23514';
  END IF;
  IF accts > 1 THEN
    RAISE EXCEPTION 'Journal % touches more than one investment account', j."journalReference" USING ERRCODE = '23514';
  END IF;
  IF (SELECT max("lineNo") FROM "ledger_entries" WHERE "journalId" = p_journal) <> n OR "a4a5_entries_digest"(p_journal) <> j."entriesDigest" THEN
    RAISE EXCEPTION 'LEDGER_ENTRIES_MISMATCH: journal % entries differ from its sealed entries digest', j."journalReference" USING ERRCODE = '23514';
  END IF;
  SELECT string_agg("ledgerAccountCode" || ':' || "direction", ',' ORDER BY "ledgerAccountCode", "direction") INTO shape
    FROM "ledger_entries" WHERE "journalId" = p_journal;
  IF j."postingTemplate" = 'REVERSAL' THEN
    IF EXISTS (
         (SELECT "ledgerAccountCode", CASE "direction" WHEN 'DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END, "amountMinor", "investmentAccountId", "investmentId"
            FROM "ledger_entries" WHERE "journalId" = j."reversalOfJournalId"
          EXCEPT ALL
          SELECT "ledgerAccountCode", "direction", "amountMinor", "investmentAccountId", "investmentId" FROM "ledger_entries" WHERE "journalId" = p_journal)
         UNION ALL
         (SELECT "ledgerAccountCode", "direction", "amountMinor", "investmentAccountId", "investmentId" FROM "ledger_entries" WHERE "journalId" = p_journal
          EXCEPT ALL
          SELECT "ledgerAccountCode", CASE "direction" WHEN 'DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END, "amountMinor", "investmentAccountId", "investmentId"
            FROM "ledger_entries" WHERE "journalId" = j."reversalOfJournalId")) THEN
      RAISE EXCEPTION 'LEDGER_ACCOUNT_NOT_ALLOWED: reversal % does not mirror its original exactly', j."journalReference" USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;
  IF NOT (
       (j."postingTemplate" = 'DEPOSIT_SETTLED' AND shape = '1010:DEBIT,2010:CREDIT')
    OR (j."postingTemplate" = 'WITHDRAWAL_SETTLED' AND shape = '1010:CREDIT,2010:DEBIT')
    OR (j."postingTemplate" = 'INVESTMENT_BOOKED' AND shape = '2010:DEBIT,2020:CREDIT')
    OR j."postingTemplate" IN ('MATURITY_SETTLED', 'REDEMPTION_SETTLED', 'ROLLOVER_SETTLED', 'INTEREST_PAYMENT_SETTLED')
    OR j."postingTemplate" IN ('WHT_REMITTANCE_POSTED', 'WHT_REMITTANCE_CORRECTED')
    OR (j."postingTemplate" = 'ADJUSTMENT' AND NOT EXISTS (
          SELECT 1 FROM "ledger_entries" WHERE "journalId" = p_journal AND "ledgerAccountCode" NOT IN ('1010', '2990')))) THEN
    RAISE EXCEPTION 'LEDGER_ACCOUNT_NOT_ALLOWED: journal % lines (%) do not fit template %', j."journalReference", shape, j."postingTemplate" USING ERRCODE = '23514';
  END IF;
  IF j."sourceType" = 'FINANCIAL_TRANSACTION' THEN
    SELECT t."amountMinor", t."investmentAccountId" INTO src_amount, src_account FROM "financial_transactions" t
     WHERE t."id" = j."sourceId" AND t."currency" = j."currency"
       AND j."postingTemplate" = CASE t."type" WHEN 'DEPOSIT' THEN 'DEPOSIT_SETTLED' ELSE 'WITHDRAWAL_SETTLED' END;
    IF src_amount IS NULL OR d <> src_amount OR acct IS DISTINCT FROM src_account THEN
      RAISE EXCEPTION 'Journal % does not match its transaction', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'INVESTMENT_BOOKING' THEN
    SELECT i."requestedAmountMinor", i."investmentAccountId" INTO src_amount, src_account FROM "investments" i
     WHERE i."id" = j."sourceId" AND i."currency" = j."currency";
    IF src_amount IS NULL OR d <> src_amount OR acct IS DISTINCT FROM src_account
       OR EXISTS (SELECT 1 FROM "ledger_entries" e WHERE e."journalId" = p_journal AND e."investmentId" IS DISTINCT FROM j."sourceId") THEN
      RAISE EXCEPTION 'Journal % does not match its investment', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'MATURITY_SETTLEMENT' THEN
    -- DR 2020 principal, DR 5010 interest, CR 2310 tax, CR 2010 principal + interest − tax (zero lines omitted).
    SELECT * INTO m FROM "investment_maturities" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "settlementJournalId" = j."id";
    IF m."id" IS NULL OR m."actualReturnMinor" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '2020', 'd', 'DEBIT', 'm', m."principalMinor", 'ia', m."investmentAccountId", 'i', m."investmentId"),
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', m."actualReturnMinor" - m."periodicInterestPaidMinor", 'ia', NULL, 'i', m."investmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', coalesce(m."taxWithheldMinor", 0) - m."periodicTaxPaidMinor", 'ia', NULL, 'i', m."investmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', m."principalMinor" + (m."actualReturnMinor" - m."periodicInterestPaidMinor")
                                                               - (coalesce(m."taxWithheldMinor", 0) - m."periodicTaxPaidMinor"), 'ia', m."investmentAccountId", 'i', m."investmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its maturity', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'INVESTMENT_REDEMPTION' THEN
    SELECT * INTO r FROM "investment_redemptions" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "approvalRequestId" = j."approvalRequestId";
    IF r."id" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '2020', 'd', 'DEBIT', 'm', r."principalMinor", 'ia', r."investmentAccountId", 'i', r."investmentId"),
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', r."accruedInterestMinor", 'ia', NULL, 'i', r."investmentId"),
         jsonb_build_object('a', '4010', 'd', 'CREDIT', 'm', r."penaltyMinor", 'ia', NULL, 'i', r."investmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', r."taxWithheldMinor", 'ia', NULL, 'i', r."investmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', r."netPayableMinor", 'ia', r."investmentAccountId", 'i', r."investmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its redemption', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'INVESTMENT_ROLLOVER' THEN
    SELECT * INTO x FROM "investment_rollovers" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "approvalRequestId" = j."approvalRequestId";
    IF x."id" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '2020', 'd', 'DEBIT', 'm', x."sourcePrincipalMinor", 'ia', x."investmentAccountId", 'i', x."sourceInvestmentId"),
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', x."grossInterestMinor" - x."periodicInterestPaidMinor", 'ia', NULL, 'i', x."sourceInvestmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', x."taxWithheldMinor" - x."periodicTaxPaidMinor", 'ia', NULL, 'i', x."sourceInvestmentId"),
         jsonb_build_object('a', '2020', 'd', 'CREDIT', 'm', x."newPrincipalMinor", 'ia', x."investmentAccountId", 'i', x."newInvestmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', x."cashCreditMinor", 'ia', x."investmentAccountId", 'i', x."sourceInvestmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its rollover', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'INTEREST_PAYMENT' THEN
    -- 0.5.0: DR 5010 period gross interest, CR 2310 period tax, CR 2010 net (investor cash only; never a bank payment).
    SELECT * INTO x FROM "investment_interest_periods" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "settlementJournalId" = j."id"
                                                       AND "settlementApprovalId" = j."approvalRequestId";
    IF x."id" IS NULL OR x."grossInterestMinor" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '5010', 'd', 'DEBIT', 'm', x."grossInterestMinor", 'ia', NULL, 'i', x."investmentId"),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', x."taxWithheldMinor", 'ia', NULL, 'i', x."investmentId"),
         jsonb_build_object('a', '2010', 'd', 'CREDIT', 'm', x."grossInterestMinor" - x."taxWithheldMinor", 'ia', x."investmentAccountId", 'i', x."investmentId"))) THEN
      RAISE EXCEPTION 'Journal % does not match its interest period', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'WHT_REMITTANCE' THEN
    -- m30: DR 2310 WHT payable / CR the batch's approved clearing account, the batch amount, after the verified bank debit.
    SELECT * INTO x FROM "wht_remittance_batches" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "journalId" = j."id"
                                                    AND "settleApprovalId" = j."approvalRequestId" AND "status" IN ('POSTED', 'CORRECTED');
    IF x."id" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', '2310', 'd', 'DEBIT', 'm', x."amountMinor", 'ia', NULL, 'i', NULL),
         jsonb_build_object('a', x."clearingAccountCode", 'd', 'CREDIT', 'm', x."amountMinor", 'ia', NULL, 'i', NULL))) THEN
      RAISE EXCEPTION 'Journal % does not match its WHT remittance batch', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'WHT_CORRECTION' THEN
    -- m30: compensating correction = the exact mirror of the posted remittance (DR clearing / CR 2310), once.
    SELECT * INTO x FROM "wht_remittance_batches" WHERE "id" = j."sourceId" AND "currency" = j."currency" AND "correctionJournalId" = j."id"
                                                    AND "correctionApprovalId" = j."approvalRequestId" AND "status" = 'CORRECTED';
    IF x."id" IS NULL OR NOT "a4a5_journal_lines_equal"(p_journal, jsonb_build_array(
         jsonb_build_object('a', x."clearingAccountCode", 'd', 'DEBIT', 'm', x."amountMinor", 'ia', NULL, 'i', NULL),
         jsonb_build_object('a', '2310', 'd', 'CREDIT', 'm', x."amountMinor", 'ia', NULL, 'i', NULL))) THEN
      RAISE EXCEPTION 'Journal % does not mirror its WHT remittance', j."journalReference" USING ERRCODE = '23514';
    END IF;
  ELSIF j."sourceType" = 'ADJUSTMENT' THEN
    IF j."sourceId" <> j."approvalRequestId" OR NOT EXISTS (
         SELECT 1 FROM "admin_approval_requests" q
          WHERE q."id" = j."approvalRequestId" AND q."action" = 'LEDGER_ADJUSTMENT' AND q."targetId" = j."currency"::text
            AND "a4a5_adjustment_lines_digest"(q."payload" -> 'journalLines') = j."entriesDigest") THEN
      RAISE EXCEPTION 'LEDGER_ENTRIES_MISMATCH: adjustment % must post exactly the lines of its approved request', j."journalReference" USING ERRCODE = '23514';
    END IF;
  END IF;
END;
$$;

-- ── 6. Approval engine: four WHT actions on wht_remittance_batch (same table, same guards, wider whitelists) ────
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
  'WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_SETTLE', 'WHT_REMITTANCE_CANCEL', 'WHT_REMITTANCE_CORRECTION'));
ALTER TABLE "admin_approval_requests" DROP CONSTRAINT "admin_approval_requests_target_type";
ALTER TABLE "admin_approval_requests" ADD CONSTRAINT "admin_approval_requests_target_type" CHECK ("targetType" IN (
  'staff_account', 'staff_role', 'investor_user', 'investment_account', 'account_quarantine',
  'product', 'investment', 'investment_maturity', 'investment_interest_period', 'financial_transaction', 'reconciliation_item', 'ledger_currency',
  'notification_template_version', 'notification_request', 'notification_delivery', 'notification_settings', 'wht_remittance_batch'));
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
      AND "targetType" = 'wht_remittance_batch' AND "targetStaffId" IS NULL));

-- ── 7. Three distinct people: WHT_REMITTANCE_AUTHORIZE and WHT_REMITTANCE_CORRECTION join the money-flow set ────
ALTER TABLE "money_flow_verifications" DROP CONSTRAINT "money_flow_verifications_action";
ALTER TABLE "money_flow_verifications" ADD CONSTRAINT "money_flow_verifications_action" CHECK ("action" IN ('INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'MATURITY_SETTLEMENT',
                                                                   'INTEREST_PAYMENT_SETTLEMENT', 'TRANSACTION_REVERSE', 'LEDGER_ADJUSTMENT',
                                                                   'WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CORRECTION'));
CREATE OR REPLACE FUNCTION "admin_approval_requests_three_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Two nested IFs on purpose: PostgreSQL checks table privileges for a whole expression before evaluating it, so the
  -- verification lookup must only be reached for the money-flow actions (six + two WHT, m30). Approvals of every other action (incl. the
  -- A2 authority-key / emergency-recovery path under the CLI role, which has no access to money_flow_verifications)
  -- never touch the table.
  IF NEW."status" = 'APPROVED' AND OLD."status" IS DISTINCT FROM 'APPROVED' AND NEW."action" IN (
       'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT', 'TRANSACTION_REVERSE', 'LEDGER_ADJUSTMENT',
       'WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CORRECTION') THEN
    IF NOT EXISTS (SELECT 1 FROM "money_flow_verifications" v
                    WHERE v."approvalRequestId" = NEW."id" AND v."action" = NEW."action" AND v."requestVersion" = OLD."version"
                      AND v."requestPayloadHash" = NEW."payloadHash" AND v."makerStaffId" IS NOT DISTINCT FROM NEW."makerStaffId"
                      AND NEW."checkerStaffId" IS NOT NULL AND v."verifierStaffId" <> NEW."checkerStaffId") THEN
      RAISE EXCEPTION 'INDEPENDENT_VERIFICATION_REQUIRED: % needs a verification by a third person before approval', NEW."action" USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ── 8. Fail-closed evidence placeholder (replaced by docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql, section 1g6) ─────────────
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "wht_remittance_batches" FOR EACH ROW EXECUTE FUNCTION "admin_a4a5_authz_guard_pending"();

-- ── 9. Proposed WHT permission keys (POL-09; in no role baseline) and the Super Admin deny-list (30 → 32) ───────
INSERT INTO "staff_permissions" ("key", "nonGrantable", "source") VALUES ('finance.wht.prepare', false, 'a4a5-proposed'), ('finance.wht.approve', false, 'a4a5-proposed');

CREATE OR REPLACE FUNCTION "staff_super_admin_forbidden_permissions"() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY[
    'kyc.compliance.final',
    'investments.approve', 'investments.book', 'investments.funding.verify',
    'investments.redemption.approve', 'investments.rollover.approve',
    'transactions.approve', 'transactions.settle.verify', 'transactions.reverse.approve',
    'portfolios.valuation-adjust.approve', 'maturities.settlement.verify',
    'finance.reconcile', 'finance.reconcile.approve', 'finance.approve',
    'compliance.aml-review', 'compliance.pep-review', 'compliance.risk-assess',
    'investors.deactivate.approve', 'accounts.activate.approve', 'accounts.change.approve',
    'bank-details.change.approve',
    'products.approve', 'campaigns.approve', 'notifications.approve',
    'audit.export.approve', 'reports.export.approve', 'documents.download.approve',
    'transactions.settle.request', 'maturities.settlement.request', 'money-flows.verify',
    'finance.wht.prepare', 'finance.wht.approve'
  ]::text[]
$$;
