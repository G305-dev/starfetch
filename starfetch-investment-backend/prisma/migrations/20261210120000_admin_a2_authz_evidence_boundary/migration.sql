-- Phase A2 — Final Authorization Security (A2-FAS): verifier-evidence boundary.
--
-- Incremental on top of 20261202120000_admin_a2_staff_governance and 20261204120000_admin_a2_independent_recovery
-- (both unchanged). Synthetic/isolated databases only until the production change is approved.
--
-- PROBLEM (proven by WS TB-02/TB-03): the runtime role writes staff_sessions, staff_step_up_grants,
-- admin_approval_requests, staff_role_assignments …, so the existing guard triggers could only check that
-- CONSISTENT records exist — not that a TOTP code or a second person was ever involved.
--
-- BOUNDARY: each security-critical INSERT / permissive UPDATE must carry "authzEvidence" = HMAC-SHA256 over a claim
-- of the exact row values, made with a key that lives in schema "admin_authz" (key-custody role starfetch_authz —
-- see docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql) and in the verifier's environment, but NOT with the runtime DB
-- role. The guard functions are SECURITY DEFINER: they read the key on the writer's behalf, verify the claim against
-- NEW, refuse anything else, and append the evidence to an append-only ledger with UNIQUE(mac) (single use).
-- Restrictive changes (revoke, consume, suspend, offboard, lock, restrict) never need evidence; widening ones do.
--
-- These triggers apply to EVERY role, including the owner. Only DDL (ALTER TABLE … DISABLE TRIGGER, owner-only)
-- bypasses them, and the reconciliation job reports rows whose evidence is missing from the ledger.

-- ── 1. Key custody schema ──────────────────────────────────────────────────────
CREATE SCHEMA "admin_authz";
REVOKE ALL ON SCHEMA "admin_authz" FROM PUBLIC;

CREATE TABLE "admin_authz"."evidence_keys" (
  "kid"        VARCHAR(64) PRIMARY KEY CHECK ("kid" ~ '^[A-Za-z0-9._-]{1,64}$'),
  "secret"     BYTEA       NOT NULL CHECK (length("secret") >= 32),
  "status"     VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' CHECK ("status" IN ('ACTIVE', 'VERIFY_ONLY', 'RETIRED')),
  "createdAt"  TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "retiredAt"  TIMESTAMPTZ(3)
);

CREATE SEQUENCE "admin_authz"."evidence_ledger_seq" AS BIGINT;
CREATE TABLE "admin_authz"."evidence_ledger" (
  "seq"        BIGINT       PRIMARY KEY,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "tableName"  VARCHAR(63)  NOT NULL,
  "operation"  CHAR(1)      NOT NULL CHECK ("operation" IN ('I', 'U')),
  "rowId"      VARCHAR(80)  NOT NULL,
  "dbUser"     VARCHAR(63)  NOT NULL,
  "kid"        VARCHAR(64)  NOT NULL,
  "mac"        CHAR(64)     NOT NULL UNIQUE,
  "claim"      JSONB        NOT NULL,
  "claimB64"   TEXT         NOT NULL,
  "entryHash"  CHAR(64)     NOT NULL
);
CREATE INDEX "evidence_ledger_table_row_idx" ON "admin_authz"."evidence_ledger" ("tableName", "rowId");
CREATE INDEX "evidence_ledger_recordedAt_idx" ON "admin_authz"."evidence_ledger" ("recordedAt");

CREATE FUNCTION "admin_authz"."reject_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AUTHZ_LEDGER_APPEND_ONLY: % on %.% is not permitted', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER "evidence_ledger_append_only" BEFORE UPDATE OR DELETE ON "admin_authz"."evidence_ledger"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."reject_mutation"();
CREATE TRIGGER "evidence_ledger_no_truncate" BEFORE TRUNCATE ON "admin_authz"."evidence_ledger"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_authz"."reject_mutation"();
CREATE TRIGGER "evidence_keys_no_delete" BEFORE DELETE ON "admin_authz"."evidence_keys"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."reject_mutation"();
CREATE TRIGGER "evidence_keys_no_truncate" BEFORE TRUNCATE ON "admin_authz"."evidence_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION "admin_authz"."reject_mutation"();

-- ── 2. Primitives (built-ins only: no extension, works on Neon without extra privileges) ─────────────────────────
-- HMAC-SHA256 (RFC 2104) over the built-in sha256(); checked against RFC 4231 vectors by the FAS e2e suite.
CREATE FUNCTION "admin_authz"."hmac_sha256"(msg BYTEA, k BYTEA) RETURNS BYTEA
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  kk BYTEA := k;
  ipad BYTEA;
  opad BYTEA;
  i INT;
BEGIN
  IF length(kk) > 64 THEN kk := sha256(kk); END IF;
  kk := kk || decode(repeat('00', 64 - length(kk)), 'hex');
  ipad := kk;
  opad := kk;
  FOR i IN 0..63 LOOP
    ipad := set_byte(ipad, i, get_byte(kk, i) # 54);
    opad := set_byte(opad, i, get_byte(kk, i) # 92);
  END LOOP;
  RETURN sha256(opad || sha256(ipad || msg));
END;
$$;

CREATE FUNCTION "admin_authz"."b64url_decode"(s TEXT) RETURNS BYTEA
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT decode(translate(s, '-_', '+/') || repeat('=', (4 - length(s) % 4) % 4), 'base64')
$$;

-- The claim representation of a column: timestamps → epoch ms; secret-at-rest columns → SHA-256 hex; else jsonb.
CREATE FUNCTION "admin_authz"."row_claim_value"(r JSONB, col TEXT, ts_cols TEXT[], digest_cols TEXT[]) RETURNS JSONB
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN r -> col IS NULL OR jsonb_typeof(r -> col) = 'null' THEN 'null'::jsonb
    WHEN col = ANY (ts_cols) THEN to_jsonb(floor(extract(epoch FROM (r ->> col)::timestamptz) * 1000)::bigint)
    WHEN col = ANY (digest_cols) THEN to_jsonb(encode(sha256(convert_to(r ->> col, 'UTF8')), 'hex'))
    ELSE r -> col
  END
$$;

CREATE FUNCTION "admin_authz"."claim_matches"(want JSONB, have JSONB) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN want IS NULL OR have IS NULL THEN false
    WHEN jsonb_typeof(want) = 'string' AND jsonb_typeof(have) = 'string'
         AND (want #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN lower(want #>> '{}') = lower(have #>> '{}')
    ELSE want = have
  END
$$;

-- ── 3. The verifier: accept one evidence string for one row write, or refuse ─────────────────────────────────────
-- Refusals use SQLSTATE 42501 (insufficient_privilege) and never include key material.
CREATE FUNCTION "admin_authz"."accept_evidence"(
  p_table TEXT, p_op TEXT, p_row_id TEXT, p_new JSONB, p_required TEXT[], p_ts TEXT[], p_digest TEXT[], p_evidence TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  parts TEXT[];
  v_key BYTEA;
  v_bytes BYTEA;
  v_claim JSONB;
  v_mac TEXT;
  v_seq BIGINT;
  -- Millisecond precision, exactly as stored in "recordedAt" (TIMESTAMPTZ(3) rounds, which would break the entry hash).
  v_at TIMESTAMPTZ := date_trunc('milliseconds', clock_timestamp());
  c TEXT;
BEGIN
  IF p_evidence IS NULL THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: % (%) needs verifier evidence for [%]', p_table, p_op, array_to_string(p_required, ',')
      USING ERRCODE = '42501';
  END IF;
  parts := string_to_array(p_evidence, '.');
  IF coalesce(array_length(parts, 1), 0) <> 4 OR parts[1] <> 'v1' OR parts[4] !~ '^[0-9a-f]{64}$' OR parts[3] !~ '^[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_INVALID: malformed evidence for %', p_table USING ERRCODE = '42501';
  END IF;
  SELECT k."secret" INTO v_key FROM "admin_authz"."evidence_keys" k WHERE k."kid" = parts[2] AND k."status" IN ('ACTIVE', 'VERIFY_ONLY');
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_INVALID: unknown or retired evidence key for %', p_table USING ERRCODE = '42501';
  END IF;
  v_bytes := "admin_authz"."b64url_decode"(parts[3]);
  v_mac := encode("admin_authz"."hmac_sha256"(convert_to('starfetch:admin:authz-evidence:v1', 'UTF8') || '\x00'::bytea || v_bytes, v_key), 'hex');
  IF v_mac <> parts[4] THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_INVALID: evidence for % does not verify', p_table USING ERRCODE = '42501';
  END IF;
  BEGIN
    v_claim := convert_from(v_bytes, 'UTF8')::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_INVALID: unreadable claim for %', p_table USING ERRCODE = '42501';
  END;
  IF jsonb_typeof(v_claim) <> 'object' OR v_claim ->> 'v' IS DISTINCT FROM '1' OR v_claim ->> 't' IS DISTINCT FROM p_table
     OR v_claim ->> 'op' IS DISTINCT FROM p_op OR lower(v_claim ->> 'id') IS DISTINCT FROM lower(p_row_id)
     OR jsonb_typeof(v_claim -> 'c') IS DISTINCT FROM 'object' OR length(coalesce(v_claim ->> 'n', '')) < 16 THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_INVALID: evidence is bound to a different table, operation or row than % %', p_table, p_op
      USING ERRCODE = '42501';
  END IF;
  -- Freshness: evidence is minted immediately before the write it authorizes. A copy that leaked (log, error report)
  -- is useless after 5 minutes, and single-use (ledger UNIQUE(mac)) before that.
  IF jsonb_typeof(v_claim -> 'iat') IS DISTINCT FROM 'number'
     OR (v_claim ->> 'iat')::numeric < floor(extract(epoch FROM v_at) * 1000) - 300000
     OR (v_claim ->> 'iat')::numeric > floor(extract(epoch FROM v_at) * 1000) + 30000 THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_INVALID: evidence for % is not fresh', p_table USING ERRCODE = '42501';
  END IF;
  FOREACH c IN ARRAY p_required LOOP
    IF NOT (v_claim -> 'c') ? c THEN
      RAISE EXCEPTION 'AUTHZ_EVIDENCE_INVALID: evidence for % does not cover column %', p_table, c USING ERRCODE = '42501';
    END IF;
  END LOOP;
  FOR c IN SELECT jsonb_object_keys(v_claim -> 'c') LOOP
    IF NOT p_new ? c OR NOT "admin_authz"."claim_matches"(v_claim -> 'c' -> c, "admin_authz"."row_claim_value"(p_new, c, p_ts, p_digest)) THEN
      RAISE EXCEPTION 'AUTHZ_EVIDENCE_INVALID: % column % differs from the verified value', p_table, c USING ERRCODE = '42501';
    END IF;
  END LOOP;
  v_seq := nextval('"admin_authz"."evidence_ledger_seq"');
  BEGIN
    INSERT INTO "admin_authz"."evidence_ledger" ("seq", "recordedAt", "tableName", "operation", "rowId", "dbUser", "kid", "mac", "claim", "claimB64", "entryHash")
    VALUES (v_seq, v_at, p_table, p_op, lower(p_row_id), session_user, parts[2], v_mac, v_claim, parts[3],
            encode(sha256(convert_to(concat_ws('|', v_seq::text, p_table, p_op, lower(p_row_id), session_user, parts[2], v_mac,
                                               floor(extract(epoch FROM v_at) * 1000)::bigint::text), 'UTF8')), 'hex'));
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'AUTHZ_EVIDENCE_REPLAYED: this evidence for % was already used', p_table USING ERRCODE = '42501';
  END;
  RETURN v_claim;
END;
$$;

-- ── 4. Per-table guards ─────────────────────────────────────────────────────────────────────────────────────────

-- 4a. Sessions: born only with evidence from the MFA verifier; afterwards only activity / idle / revocation move.
CREATE FUNCTION "admin_authz"."guard_staff_sessions"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  mut TEXT[] := ARRAY['lastActivityAt', 'idleExpiresAt', 'revokedAt', 'revokeReason', 'factorId'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['staffAccountId', 'tokenHash', 'factorId', 'amr', 'recoveryCodeUsed', 'mfaVerifiedAt', 'createdAt', 'absoluteExpiresAt', 'ipClassHash'],
      ARRAY['mfaVerifiedAt', 'createdAt', 'absoluteExpiresAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - mut) IS DISTINCT FROM (to_jsonb(OLD) - mut) THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: staff session % is immutable except activity, idle expiry and revocation', OLD."id" USING ERRCODE = '42501';
  END IF;
  IF OLD."revokedAt" IS NOT NULL AND (NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt" OR NEW."revokeReason" IS DISTINCT FROM OLD."revokeReason"
                                     OR NEW."idleExpiresAt" IS DISTINCT FROM OLD."idleExpiresAt") THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: staff session % is revoked; revocation is final', OLD."id" USING ERRCODE = '42501';
  END IF;
  -- Authenticator rotation moves the rotating session onto the new factor, which must already be the staff member's
  -- ACTIVE factor (its activation needed the step-up verifier's evidence in the same transaction). Idle expiry never
  -- passes the absolute expiry.
  IF NEW."factorId" IS DISTINCT FROM OLD."factorId" AND (OLD."revokedAt" IS NOT NULL OR NOT EXISTS (
       SELECT 1 FROM public."staff_mfa_factors" f WHERE f."id" = NEW."factorId" AND f."staffAccountId" = NEW."staffAccountId" AND f."status" = 'ACTIVE')) THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: a session moves only to the staff member''s ACTIVE authenticator' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- 4b. Step-up grants: born unconsumed, with evidence from the step-up verifier, for a live session of the same staff
--     member; afterwards only consumption.
CREATE FUNCTION "admin_authz"."guard_staff_step_up_grants"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."consumedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: a step-up grant is created unconsumed' USING ERRCODE = '42501';
    END IF;
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['staffAccountId', 'sessionId', 'challengeId', 'tokenHash', 'operation', 'targetType', 'targetId', 'targetVersion', 'payloadHash', 'expiresAt', 'createdAt'],
      ARRAY['expiresAt', 'createdAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NOT EXISTS (SELECT 1 FROM public."staff_sessions" s
                    WHERE s."id" = NEW."sessionId" AND s."staffAccountId" = NEW."staffAccountId" AND s."revokedAt" IS NULL
                      AND s."recoveryCodeUsed" = false) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: a step-up grant needs a live session of the same staff member' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'consumedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'consumedAt')
     OR (OLD."consumedAt" IS NOT NULL AND NEW."consumedAt" IS DISTINCT FROM OLD."consumedAt") THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: step-up grant % is immutable except one-time consumption', OLD."id" USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- 4c. Approval requests: creation needs the maker's evidence (STAFF makers: bound to the maker's consumed step-up
--     grant); APPROVAL needs the checker's evidence (STAFF checkers: bound to the checker's consumed
--     governance.approve grant for this request and version). Rejection/cancellation/expiry are restrictive.
CREATE FUNCTION "admin_authz"."guard_admin_approval_requests"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claim JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['action', 'targetType', 'targetId', 'targetStaffId', 'targetVersion', 'payloadHash', 'makerKind', 'makerStaffId', 'makerSessionId',
            'makerAuthorityKeyId', 'makerSignatureHash', 'makerPermission', 'checkerPermission', 'emergency', 'expiresAt'],
      ARRAY['expiresAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."makerKind" = 'STAFF' AND NOT EXISTS (
         SELECT 1 FROM public."staff_step_up_grants" g
          WHERE g."id"::text = claim -> 'x' ->> 'makerGrant' AND g."staffAccountId" = NEW."makerStaffId" AND g."sessionId" = NEW."makerSessionId"
            AND (g."operation" = 'governance.request.' || NEW."action"
                 OR (NEW."action" = 'STAFF_RECOVERY_COMPLETE' AND g."operation" = 'governance.recovery.authorize'))
            AND g."payloadHash" = NEW."payloadHash" AND g."consumedAt" IS NOT NULL
            -- Same target and version as the request (an invitation's step-up targets the directory, the future id
            -- does not exist yet).
            AND g."targetVersion" = NEW."targetVersion"
            AND ((NEW."action" = 'STAFF_INVITE' AND g."targetType" = 'staff_directory' AND g."targetId" = 'invite')
                 OR (NEW."action" <> 'STAFF_INVITE' AND g."targetType" = NEW."targetType" AND g."targetId" = NEW."targetId"))) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: a staff-made approval request must be backed by the maker''s consumed step-up grant' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."status" = 'APPROVED' AND OLD."status" IS DISTINCT FROM 'APPROVED' THEN
    IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
      RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: approving request % needs fresh checker evidence', OLD."id" USING ERRCODE = '42501';
    END IF;
    claim := "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
      ARRAY['status', 'checkerKind', 'checkerStaffId', 'checkerSessionId', 'authorityKeyId', 'authoritySignatureHash', 'decidedAt'],
      ARRAY['decidedAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    IF NEW."checkerKind" = 'STAFF' AND NOT EXISTS (
         SELECT 1 FROM public."staff_step_up_grants" g
          WHERE g."id"::text = claim -> 'x' ->> 'checkerGrant' AND g."staffAccountId" = NEW."checkerStaffId"
            AND g."sessionId" = NEW."checkerSessionId" AND g."operation" = 'governance.approve'
            AND g."targetType" = 'admin_approval_request' AND g."targetId" = NEW."id"::text AND g."targetVersion" = OLD."version"
            AND g."consumedAt" IS NOT NULL) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: a maker-checker approval must be backed by the checker''s consumed step-up grant for this request'
        USING ERRCODE = '42501';
    END IF;
    -- Independent Super Admin recovery (no second person, by policy): the approval is bound to the authorizer's own
    -- consumed governance.recovery.authorize grant — the same grant the decision record names.
    IF NEW."checkerKind" = 'SINGLE_AUTHORIZER' AND NOT EXISTS (
         SELECT 1 FROM public."staff_step_up_grants" g
          WHERE g."id"::text = claim -> 'x' ->> 'authorizerGrant' AND g."id"::text = NEW."decisionDetails" ->> 'authorizerStepUpGrantId'
            AND g."staffAccountId" = NEW."makerStaffId" AND g."sessionId" = NEW."makerSessionId"
            AND g."operation" = 'governance.recovery.authorize' AND g."targetType" = 'staff_account' AND g."targetId" = NEW."targetId"
            AND g."targetVersion" = NEW."targetVersion" AND g."payloadHash" = NEW."payloadHash"
            AND g."consumedAt" IS NOT NULL) THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: an independent recovery authorization must be backed by the authorizer''s consumed step-up grant'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: approval evidence of % can only change when it is approved', OLD."id" USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- 4d. Role assignments and role-definition approvals: created only with governance/CLI evidence (this also closes the
--     runtime path to bootstrap = true SUPER_ADMIN rows). Revocation stays evidence-free (restrictive).
CREATE FUNCTION "admin_authz"."guard_staff_role_assignments"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['staffAccountId', 'roleKey', 'status', 'grantedApprovalId', 'bootstrap'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
    RETURN NEW;
  END IF;
  IF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: role assignment evidence is immutable' USING ERRCODE = '42501';
  END IF;
  -- Activation of an approved assignment follows the (evidence-backed) activation of the account itself.
  IF NEW."status" = 'ACTIVE' AND OLD."status" IS DISTINCT FROM 'ACTIVE' AND NOT EXISTS (
       SELECT 1 FROM public."staff_accounts" a WHERE a."id" = NEW."staffAccountId" AND a."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: a role assignment becomes ACTIVE only for an ACTIVE staff account' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION "admin_authz"."guard_staff_role_approvals"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
    ARRAY['kind', 'roleKey', 'approvalRequestId', 'makerStaffId', 'checkerStaffId'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  RETURN NEW;
END;
$$;

-- 4e. Staff accounts: creation, (re)activation, a NEW password hash, an email change and the bootstrap marker need
--     evidence. Suspension, offboarding, re-invitation, lockout, recovery restriction and version bumps do not.
--     (Clearing a recovery restriction stays chained by staff_accounts_recovery_review_guard to a RECOVERY_COMPLETED
--     authorization, which is chained to an evidence-backed approval, password and authenticator.)
CREATE FUNCTION "admin_authz"."guard_staff_accounts"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  req TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['email', 'normalizedEmail', 'status', 'passwordHash', 'isBootstrapIdentity'], ARRAY[]::TEXT[], ARRAY['passwordHash'], NEW."authzEvidence");
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: staff account id is immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" AND NEW."status" IN ('ACTIVE', 'PENDING_MFA') THEN req := req || 'status'::TEXT; END IF;
  IF NEW."passwordHash" IS DISTINCT FROM OLD."passwordHash" AND NEW."passwordHash" IS NOT NULL THEN req := req || 'passwordHash'::TEXT; END IF;
  IF NEW."email" IS DISTINCT FROM OLD."email" THEN req := req || 'email'::TEXT; END IF;
  IF NEW."normalizedEmail" IS DISTINCT FROM OLD."normalizedEmail" THEN req := req || 'normalizedEmail'::TEXT; END IF;
  IF NEW."isBootstrapIdentity" IS DISTINCT FROM OLD."isBootstrapIdentity" THEN req := req || 'isBootstrapIdentity'::TEXT; END IF;
  IF cardinality(req) > 0 THEN
    IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
      RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: staff_accounts (U) needs fresh verifier evidence for [%]', array_to_string(req, ',') USING ERRCODE = '42501';
    END IF;
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), req, ARRAY[]::TEXT[], ARRAY['passwordHash'], NEW."authzEvidence");
  ELSIF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence" THEN
    IF NEW."authzEvidence" IS NULL THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: staff account evidence cannot be cleared' USING ERRCODE = '42501';
    END IF;
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW), ARRAY[]::TEXT[], ARRAY[]::TEXT[], ARRAY['passwordHash'], NEW."authzEvidence");
  END IF;
  RETURN NEW;
END;
$$;

-- 4f. Authenticators: activation needs evidence; REVOKED is final; ACTIVE never returns to PENDING; owner/type are
--     immutable; the TOTP replay counter never moves backwards. (The secret itself is AES-GCM with AAD bound to
--     staff id + factor id + key version, so the runtime role cannot mint a usable secret.)
CREATE FUNCTION "admin_authz"."guard_staff_mfa_factors"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' THEN
      PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
        ARRAY['staffAccountId', 'type', 'status'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
    ELSIF NEW."authzEvidence" IS NOT NULL THEN
      PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
        ARRAY['staffAccountId', 'type', 'status'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."staffAccountId" <> OLD."staffAccountId" OR NEW."type" <> OLD."type" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: authenticator owner, type and creation time are immutable' USING ERRCODE = '42501';
  END IF;
  IF OLD."status" = 'REVOKED' AND NEW."status" <> 'REVOKED' THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: a revoked authenticator cannot be reactivated' USING ERRCODE = '42501';
  END IF;
  IF OLD."status" = 'ACTIVE' AND NEW."status" = 'PENDING' THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: an active authenticator cannot return to pending' USING ERRCODE = '42501';
  END IF;
  IF NEW."lastUsedStep" < OLD."lastUsedStep" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: the TOTP replay counter cannot move backwards' USING ERRCODE = '42501';
  END IF;
  IF NEW."status" = 'ACTIVE' AND OLD."status" <> 'ACTIVE' THEN
    IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
      RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: activating an authenticator needs fresh verifier evidence' USING ERRCODE = '42501';
    END IF;
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
      ARRAY['staffAccountId', 'status'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  ELSIF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: authenticator evidence changes only on activation' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- 4g. Password reset tokens: issued only with evidence; afterwards attempts only grow and consumption/revocation
--     is final.
CREATE FUNCTION "admin_authz"."guard_staff_password_resets"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  mut TEXT[] := ARRAY['attempts', 'consumedAt', 'revokedAt'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
      ARRAY['staffAccountId', 'tokenHash', 'expiresAt'], ARRAY['expiresAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - mut) IS DISTINCT FROM (to_jsonb(OLD) - mut) OR NEW."attempts" < OLD."attempts"
     OR (OLD."consumedAt" IS NOT NULL AND NEW."consumedAt" IS DISTINCT FROM OLD."consumedAt")
     OR (OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt") THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: password reset % only records attempts, consumption and revocation', OLD."id" USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- 4h. Login / enrolment challenges: they are the record that the PASSWORD was verified, and /auth/mfa/verify trusts
--     them; so they are born only with evidence from the password verifier (or from the verifier that re-issued /
--     advanced a challenge whose token it checked). Afterwards: counters only grow, consumption and locks are final,
--     the binding never changes, an ENROLMENT challenge becomes LOGIN only with evidence (after the new authenticator
--     was confirmed), and the enrolment factor is set once to a factor of the same staff member.
--     STEP_UP challenges need no evidence: a step-up grant is only created with the step-up verifier's evidence.
CREATE FUNCTION "admin_authz"."guard_staff_auth_challenges"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  mut TEXT[] := ARRAY['attempts', 'consumedAt', 'consumedReason', 'lockedAt', 'replacedById', 'purpose', 'enrolmentFactorId', 'authzEvidence'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."purpose" IN ('LOGIN', 'ENROLMENT') THEN
      PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'I', NEW."id"::text, to_jsonb(NEW),
        ARRAY['staffAccountId', 'purpose', 'tokenHash', 'ipClassHash', 'enrolmentFactorId', 'passwordVerifiedAt', 'expiresAt'],
        ARRAY['passwordVerifiedAt', 'expiresAt'], ARRAY[]::TEXT[], NEW."authzEvidence");
    ELSIF NEW."authzEvidence" IS NOT NULL THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: step-up challenges carry no evidence' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - mut) IS DISTINCT FROM (to_jsonb(OLD) - mut) THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: challenge % binding (staff, token, IP class, expiry, password time, step-up target) is immutable', OLD."id"
      USING ERRCODE = '42501';
  END IF;
  IF NEW."attempts" < OLD."attempts"
     OR (OLD."consumedAt" IS NOT NULL AND NEW."consumedAt" IS DISTINCT FROM OLD."consumedAt")
     OR (OLD."lockedAt" IS NOT NULL AND NEW."lockedAt" IS DISTINCT FROM OLD."lockedAt")
     OR (OLD."replacedById" IS NOT NULL AND NEW."replacedById" IS DISTINCT FROM OLD."replacedById") THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: challenge % counters only grow and consumption / lock / replacement are final', OLD."id" USING ERRCODE = '42501';
  END IF;
  IF NEW."enrolmentFactorId" IS DISTINCT FROM OLD."enrolmentFactorId" AND (OLD."enrolmentFactorId" IS NOT NULL OR NOT EXISTS (
       SELECT 1 FROM public."staff_mfa_factors" f WHERE f."id" = NEW."enrolmentFactorId" AND f."staffAccountId" = NEW."staffAccountId" AND f."status" = 'PENDING')) THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: the enrolment factor of challenge % is set once, to a pending factor of the same staff member', OLD."id"
      USING ERRCODE = '42501';
  END IF;
  IF NEW."purpose" IS DISTINCT FROM OLD."purpose" THEN
    IF NOT (OLD."purpose" = 'ENROLMENT' AND NEW."purpose" = 'LOGIN') THEN
      RAISE EXCEPTION 'AUTHZ_BOUNDARY: a challenge only moves from ENROLMENT to LOGIN' USING ERRCODE = '42501';
    END IF;
    IF NEW."authzEvidence" IS NOT DISTINCT FROM OLD."authzEvidence" THEN
      RAISE EXCEPTION 'AUTHZ_EVIDENCE_REQUIRED: moving challenge % to LOGIN needs fresh verifier evidence', OLD."id" USING ERRCODE = '42501';
    END IF;
    PERFORM "admin_authz"."accept_evidence"(TG_TABLE_NAME, 'U', NEW."id"::text, to_jsonb(NEW),
      ARRAY['staffAccountId', 'purpose'], ARRAY[]::TEXT[], ARRAY[]::TEXT[], NEW."authzEvidence");
  ELSIF NEW."authzEvidence" IS DISTINCT FROM OLD."authzEvidence" THEN
    RAISE EXCEPTION 'AUTHZ_BOUNDARY: challenge evidence changes only with the ENROLMENT → LOGIN transition' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- ── 5. Evidence columns + triggers ───────────────────────────────────────────────────────────────────────────────
ALTER TABLE "staff_sessions"          ADD COLUMN "authzEvidence" TEXT;
ALTER TABLE "staff_step_up_grants"    ADD COLUMN "authzEvidence" TEXT;
ALTER TABLE "admin_approval_requests" ADD COLUMN "authzEvidence" TEXT;
ALTER TABLE "staff_role_assignments"  ADD COLUMN "authzEvidence" TEXT;
ALTER TABLE "staff_role_approvals"    ADD COLUMN "authzEvidence" TEXT;
ALTER TABLE "staff_accounts"          ADD COLUMN "authzEvidence" TEXT;
ALTER TABLE "staff_mfa_factors"       ADD COLUMN "authzEvidence" TEXT;
ALTER TABLE "staff_password_resets"   ADD COLUMN "authzEvidence" TEXT;
ALTER TABLE "staff_auth_challenges"   ADD COLUMN "authzEvidence" TEXT;

-- "zz_" so each runs after the existing BEFORE guards of the same table (PostgreSQL fires them in name order).
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "staff_sessions"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_staff_sessions"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "staff_step_up_grants"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_staff_step_up_grants"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "admin_approval_requests"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_admin_approval_requests"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "staff_role_assignments"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_staff_role_assignments"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT ON "staff_role_approvals"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_staff_role_approvals"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "staff_accounts"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_staff_accounts"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "staff_mfa_factors"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_staff_mfa_factors"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "staff_password_resets"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_staff_password_resets"();
CREATE TRIGGER "zz_authz_evidence_guard" BEFORE INSERT OR UPDATE ON "staff_auth_challenges"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."guard_staff_auth_challenges"();

-- ── 6. Independent verification for the auditor role (granted in ADMIN_A2_AUTHZ_PRIVILEGES.sql) ─────────────────
-- Re-verifies the MAC of every ledger entry in a range and returns the entries that do NOT verify (e.g. rows inserted
-- by someone who bypassed accept_evidence with owner DDL). Reveals no key material.
CREATE FUNCTION "admin_authz"."verify_ledger"(p_from BIGINT, p_to BIGINT)
RETURNS TABLE ("seq" BIGINT, "tableName" VARCHAR, "rowId" VARCHAR, "problem" TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e RECORD;
  k BYTEA;
  calc TEXT;
BEGIN
  FOR e IN SELECT l.* FROM "admin_authz"."evidence_ledger" l WHERE l."seq" BETWEEN p_from AND p_to ORDER BY l."seq" LOOP
    SELECT ek."secret" INTO k FROM "admin_authz"."evidence_keys" ek WHERE ek."kid" = e."kid";
    IF k IS NULL THEN
      seq := e."seq"; "tableName" := e."tableName"; "rowId" := e."rowId"; problem := 'UNKNOWN_KEY'; RETURN NEXT; CONTINUE;
    END IF;
    calc := encode("admin_authz"."hmac_sha256"(convert_to('starfetch:admin:authz-evidence:v1', 'UTF8') || '\x00'::bytea
                                               || "admin_authz"."b64url_decode"(e."claimB64"), k), 'hex');
    IF calc <> e."mac" THEN
      seq := e."seq"; "tableName" := e."tableName"; "rowId" := e."rowId"; problem := 'MAC_MISMATCH'; RETURN NEXT; CONTINUE;
    END IF;
    IF e."entryHash" <> encode(sha256(convert_to(concat_ws('|', e."seq"::text, e."tableName", e."operation", e."rowId", e."dbUser", e."kid", e."mac",
                                                           floor(extract(epoch FROM e."recordedAt") * 1000)::bigint::text), 'UTF8')), 'hex') THEN
      seq := e."seq"; "tableName" := e."tableName"; "rowId" := e."rowId"; problem := 'ENTRY_HASH_MISMATCH'; RETURN NEXT;
    END IF;
  END LOOP;
END;
$$;

-- ── 7. A1/A2 → FAS upgrade: rows that existed before the boundary was installed ────────────────────────────────────
-- They carry no evidence (nothing could seal them). They are listed once, here, so reconciliation can tell a legacy
-- row from a row that appeared later without evidence (which is only possible by disabling the guards with owner DDL).
CREATE TABLE "admin_authz"."boundary_info" (
  "id"          SMALLINT PRIMARY KEY CHECK ("id" = 1),
  "installedAt" TIMESTAMPTZ(3) NOT NULL
);
INSERT INTO "admin_authz"."boundary_info" ("id", "installedAt") VALUES (1, clock_timestamp());
CREATE TABLE "admin_authz"."legacy_rows" (
  "tableName" VARCHAR(63) NOT NULL,
  "rowId"     VARCHAR(80) NOT NULL,
  PRIMARY KEY ("tableName", "rowId")
);
INSERT INTO "admin_authz"."legacy_rows" ("tableName", "rowId")
          SELECT 'staff_sessions', lower("id"::text) FROM "staff_sessions"
UNION ALL SELECT 'staff_step_up_grants', lower("id"::text) FROM "staff_step_up_grants"
UNION ALL SELECT 'admin_approval_requests', lower("id"::text) FROM "admin_approval_requests"
UNION ALL SELECT 'staff_role_assignments', lower("id"::text) FROM "staff_role_assignments"
UNION ALL SELECT 'staff_role_approvals', lower("id"::text) FROM "staff_role_approvals"
UNION ALL SELECT 'staff_accounts', lower("id"::text) FROM "staff_accounts"
UNION ALL SELECT 'staff_mfa_factors', lower("id"::text) FROM "staff_mfa_factors"
UNION ALL SELECT 'staff_password_resets', lower("id"::text) FROM "staff_password_resets"
UNION ALL SELECT 'staff_auth_challenges', lower("id"::text) FROM "staff_auth_challenges";
CREATE TRIGGER "boundary_info_append_only" BEFORE UPDATE OR DELETE ON "admin_authz"."boundary_info"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."reject_mutation"();
CREATE TRIGGER "legacy_rows_append_only" BEFORE INSERT OR UPDATE OR DELETE ON "admin_authz"."legacy_rows"
  FOR EACH ROW EXECUTE FUNCTION "admin_authz"."reject_mutation"();

-- ── 8. Reconciliation (independent of runtime-writable records) ──────────────────────────────────────────────────
-- For every protected row: the evidence it carries must be a ledger entry for that same table and row; a row with no
-- evidence must be legacy or be in a state that never needs evidence. Read-only; returns one line per finding.
-- Run by the auditor credential (never the runtime one) from the monitoring job; see ADMIN_A2_AUTHZ_MONITORING.md.
CREATE FUNCTION "admin_authz"."reconcile"()
RETURNS TABLE ("tableName" TEXT, "rowId" TEXT, "finding" TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t TEXT;
  -- Rows that legitimately carry no evidence: pending authenticators and step-up challenges.
  unsealed_ok TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests', 'staff_role_assignments',
                           'staff_role_approvals', 'staff_accounts', 'staff_mfa_factors', 'staff_password_resets',
                           'staff_auth_challenges'] LOOP
    unsealed_ok := CASE t
      WHEN 'staff_mfa_factors' THEN 'r."confirmedAt" IS NULL'
      WHEN 'staff_auth_challenges' THEN 'r."purpose" = ''STEP_UP'''
      ELSE 'false' END;
    RETURN QUERY EXECUTE format($q$
      SELECT %1$L::text, lower(r."id"::text),
             CASE WHEN r."authzEvidence" IS NULL THEN 'MISSING_EVIDENCE' ELSE 'EVIDENCE_NOT_IN_LEDGER' END
        FROM public.%1$I r
       WHERE (r."authzEvidence" IS NULL AND NOT (%2$s)
              AND NOT EXISTS (SELECT 1 FROM "admin_authz"."legacy_rows" l WHERE l."tableName" = %1$L AND l."rowId" = lower(r."id"::text)))
          OR (r."authzEvidence" IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM "admin_authz"."evidence_ledger" e
                 WHERE e."tableName" = %1$L AND e."rowId" = lower(r."id"::text) AND e."mac" = split_part(r."authzEvidence", '.', 4)))
    $q$, t, unsealed_ok);
  END LOOP;
END;
$$;

-- Non-secret ledger metadata for export to the independent audit destination (no claims, no token hashes).
CREATE FUNCTION "admin_authz"."ledger_entries"(p_after BIGINT, p_limit INT)
RETURNS TABLE ("seq" BIGINT, "recordedAt" TIMESTAMPTZ, "tableName" VARCHAR, "operation" CHAR, "rowId" VARCHAR, "dbUser" VARCHAR,
               "kid" VARCHAR, "mac" CHAR, "entryHash" CHAR)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT l."seq", l."recordedAt", l."tableName", l."operation", l."rowId", l."dbUser", l."kid", l."mac", l."entryHash"
    FROM "admin_authz"."evidence_ledger" l
   WHERE l."seq" > p_after ORDER BY l."seq" LIMIT LEAST(GREATEST(p_limit, 1), 10000)
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA "admin_authz" FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA "admin_authz" FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA "admin_authz" FROM PUBLIC;
