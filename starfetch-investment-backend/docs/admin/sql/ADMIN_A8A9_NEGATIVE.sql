-- =============================================================================
-- Starfetch Admin A8/A9 — NEGATIVE verification of the documents / support / exports / settings trust boundary.
-- Run CONNECTED AS each restricted role (never as the owner):
--
--   psql "$EXPORT_WORKER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v as=xwk  -f docs/admin/sql/ADMIN_A8A9_NEGATIVE.sql
--   psql "$APP_DATABASE_URL"           -X -v ON_ERROR_STOP=1 -v as=app  -f docs/admin/sql/ADMIN_A8A9_NEGATIVE.sql
--   psql "$CLI_DATABASE_URL"           -X -v ON_ERROR_STOP=1 -v as=cli  -f docs/admin/sql/ADMIN_A8A9_NEGATIVE.sql
--   psql "$AUDITOR_DATABASE_URL"       -X -v ON_ERROR_STOP=1 -v as=aud  -f docs/admin/sql/ADMIN_A8A9_NEGATIVE.sql
--   psql "$PROVISIONER_DATABASE_URL"   -X -v ON_ERROR_STOP=1 -v as=prov -f docs/admin/sql/ADMIN_A8A9_NEGATIVE.sql
--
-- Same method as ADMIN_A7_NEGATIVE.sql (which, like ADMIN_A4A5_NEGATIVE.sql, stays in force unchanged):
--   priv  — must be refused by the GRANTS (SQLSTATE 42501, "permission denied" / not owner / cannot SET ROLE).
--   guard — the role holds the privilege its real job needs, so the refusal must come from the CUSTODY guard
--           (42501 with an AUTHZ_ prefix: missing / forged / replayed evidence, no live approval, no live session).
--   single_actor — a forged same-person settings insert must hit the exact M32 policy refusal (SQLSTATE 42501).
--   integ — the row passes custody but breaks a database invariant: an integrity trigger or CHECK (42501 / 23514 /
--           55000 / P0001 whose message is NOT a grant denial): download windows, single redemption, the export state
--           machine and digest, requester-only retrieval, closed tickets, append-only rows.
-- Any other error (NOT NULL 23502, unknown column, syntax, a grant denial where a guard was expected) is a FAIL.
-- A check that needs particular rows declares a `needs` predicate; when it is false the check is reported SKIP (an
-- UPDATE of zero rows proves nothing). The A8/A9 e2e suite runs this file on populated tables and requires 0 skipped.
-- For `as=xwk` a catalog section additionally proves the export worker identity is exactly the dedicated least-privileged
-- role (exact table / column grants, no attributes, no outbound or unexpected incoming memberships, owns nothing, no custody schema, no sequences, no
-- callable SECURITY DEFINER function). Every attempt runs in its own subtransaction and the script ends with ROLLBACK.
-- Synthetic / staging use; it never commits.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?as}
\else
  DO $$ BEGIN RAISE EXCEPTION 'pass -v as=xwk|app|cli|aud|prov'; END $$;
\endif
SELECT set_config('starfetch.as', :'as', false) \gset sf_discard_
BEGIN;
CREATE TEMP TABLE sf_neg89 (id text, who text, kind text, needs text, stmt text) ON COMMIT DROP;
INSERT INTO sf_neg89 VALUES
  -- ── export worker: privilege denials (money, credentials, PII, custody, approvals, support, documents, settings) ──
  ('X01 xwk SELECT ledger entries',                   'xwk', 'priv', NULL, $s$SELECT count(*) FROM ledger_entries$s$),
  ('X02 xwk INSERT a journal',                        'xwk', 'priv', NULL, $s$INSERT INTO ledger_journals (id) VALUES (gen_random_uuid())$s$),
  ('X03 xwk SELECT bank account records',             'xwk', 'priv', NULL, $s$SELECT count(*) FROM bank_account_records$s$),
  ('X04 xwk SELECT staff e-mail addresses',           'xwk', 'priv', NULL, $s$SELECT email FROM staff_accounts LIMIT 1$s$),
  ('X05 xwk SELECT staff password hashes',            'xwk', 'priv', NULL, $s$SELECT "passwordHash" FROM staff_accounts LIMIT 1$s$),
  ('X06 xwk SELECT staff sessions',                   'xwk', 'priv', NULL, $s$SELECT count(*) FROM staff_sessions$s$),
  ('X07 xwk SELECT MFA secrets',                      'xwk', 'priv', NULL, $s$SELECT "secretCiphertext" FROM staff_mfa_factors LIMIT 1$s$),
  ('X08 xwk SELECT approval payloads',                'xwk', 'priv', NULL, $s$SELECT payload FROM admin_approval_requests LIMIT 1$s$),
  ('X09 xwk SELECT approval reasons',                 'xwk', 'priv', NULL, $s$SELECT reason FROM admin_approval_requests LIMIT 1$s$),
  ('X10 xwk INSERT an approval request',              'xwk', 'priv', NULL, $s$INSERT INTO admin_approval_requests (id) VALUES (gen_random_uuid())$s$),
  ('X11 xwk SELECT account owners',                   'xwk', 'priv', NULL, $s$SELECT "ownerUserId" FROM investment_accounts LIMIT 1$s$),
  ('X12 xwk UPDATE an account status',                'xwk', 'priv', NULL, $s$UPDATE investment_accounts SET status = 'ACTIVE'$s$),
  ('X13 xwk SELECT investor e-mail addresses',        'xwk', 'priv', NULL, $s$SELECT email FROM users LIMIT 1$s$),
  ('X14 xwk SELECT KYC profiles',                     'xwk', 'priv', NULL, $s$SELECT count(*) FROM individual_kyc_profiles$s$),
  ('X15 xwk SELECT KYC documents',                    'xwk', 'priv', NULL, $s$SELECT count(*) FROM individual_kyc_documents$s$),
  ('X16 xwk SELECT delivery recipients',              'xwk', 'priv', NULL, $s$SELECT "messageId" FROM notification_deliveries LIMIT 1$s$),
  ('X17 xwk SELECT support messages',                 'xwk', 'priv', NULL, $s$SELECT count(*) FROM support_messages$s$),
  ('X18 xwk SELECT support tickets',                  'xwk', 'priv', NULL, $s$SELECT count(*) FROM support_tickets$s$),
  ('X19 xwk SELECT internal notes',                   'xwk', 'priv', NULL, $s$SELECT count(*) FROM support_internal_notes$s$),
  ('X20 xwk SELECT document grants',                  'xwk', 'priv', NULL, $s$SELECT count(*) FROM document_access_grants$s$),
  ('X21 xwk INSERT a settings version',               'xwk', 'priv', NULL, $s$INSERT INTO admin_setting_versions (id) VALUES (gen_random_uuid())$s$),
  ('X22 xwk INSERT an export job',                    'xwk', 'priv', NULL, $s$INSERT INTO report_export_jobs (id) VALUES (gen_random_uuid())$s$),
  ('X23 xwk rewrite export parameters',               'xwk', 'priv', NULL, $s$UPDATE report_export_jobs SET parameters = '{}'::jsonb$s$),
  ('X24 xwk rewrite the requester',                   'xwk', 'priv', NULL, $s$UPDATE report_export_jobs SET "requestedByStaffId" = "approvedByStaffId"$s$),
  ('X25 xwk extend the retention',                    'xwk', 'priv', NULL, $s$UPDATE report_export_jobs SET "retentionHours" = 72$s$),
  ('X26 xwk DELETE export jobs',                      'xwk', 'priv', NULL, $s$DELETE FROM report_export_jobs$s$),
  ('X27 xwk TRUNCATE artifacts',                      'xwk', 'priv', NULL, $s$TRUNCATE report_export_artifacts$s$),
  ('X28 xwk rewrite an artifact digest',              'xwk', 'priv', NULL, $s$UPDATE report_export_artifacts SET "contentSha256" = repeat('0', 64)$s$),
  ('X29 xwk SELECT retrievals',                       'xwk', 'priv', NULL, $s$SELECT count(*) FROM report_export_retrievals$s$),
  ('X30 xwk INSERT a retrieval',                      'xwk', 'priv', NULL, $s$INSERT INTO report_export_retrievals (id) VALUES (gen_random_uuid())$s$),
  ('X31 xwk UPDATE the audit chain',                  'xwk', 'priv', NULL, $s$UPDATE admin_audit_events SET "actorStaffId" = NULL$s$),
  ('X32 xwk DELETE the audit chain',                  'xwk', 'priv', NULL, $s$DELETE FROM admin_audit_events$s$),
  ('X33 xwk SELECT custody evidence keys',            'xwk', 'priv', NULL, $s$SELECT count(*) FROM admin_authz.evidence_keys$s$),
  ('X34 xwk call a custody function',                 'xwk', 'priv', NULL, $s$SELECT admin_authz.a8a9_is_export_worker()$s$),
  ('X35 xwk CREATE a table in public',                'xwk', 'priv', NULL, $s$CREATE TABLE public.sf_neg89_probe (x int)$s$),
  ('X36 xwk DISABLE the export triggers',             'xwk', 'priv', NULL, $s$ALTER TABLE report_export_jobs DISABLE TRIGGER USER$s$),
  ('X37 xwk SET ROLE to the runtime role',            'xwk', 'priv', NULL, $s$SET ROLE starfetch_app$s$),
  ('X38 xwk SET ROLE to the notification worker',     'xwk', 'priv', NULL, $s$SET ROLE starfetch_notification_worker$s$),
  -- ── export worker: invariant refusals on populated export tables (it holds the column privileges) ─────────────────
  ('Y01 xwk mark a QUEUED job READY (no claim)',      'xwk', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs WHERE status = 'QUEUED')$n$,
     $s$UPDATE report_export_jobs SET status = 'READY', "completedAt" = clock_timestamp(), "expiresAt" = clock_timestamp() + interval '1 hour', "contentSha256" = repeat('a', 64),
          "rowCount" = 0, "byteCount" = 0, version = version + 1 WHERE status = 'QUEUED'$s$),
  ('Y02 xwk revive an EXPIRED job',                   'xwk', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs WHERE status = 'EXPIRED')$n$,
     $s$UPDATE report_export_jobs SET status = 'READY', version = version + 1 WHERE status = 'EXPIRED'$s$),
  ('Y03 xwk extend a READY job past its retention',   'xwk', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs WHERE status = 'READY')$n$,
     $s$UPDATE report_export_jobs SET "expiresAt" = "expiresAt" + interval '30 days', version = version + 1 WHERE status = 'READY'$s$),
  ('Y04 xwk skip a version',                          'xwk', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs WHERE status = 'READY')$n$,
     $s$UPDATE report_export_jobs SET version = version + 2 WHERE status = 'READY'$s$),
  ('Y05 xwk store a second artifact for a READY job', 'xwk', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs j WHERE j.status = 'READY')$n$,
     $s$INSERT INTO report_export_artifacts ("jobId", content, "contentSha256", "byteCount") SELECT j.id, 'x'::bytea, encode(sha256('x'::bytea), 'hex'), 1
          FROM report_export_jobs j WHERE j.status = 'READY' LIMIT 1$s$),
  ('Y06 xwk purge the file of a READY job',           'xwk', 'integ', $n$EXISTS (SELECT 1 FROM report_export_artifacts a JOIN report_export_jobs j ON j.id = a."jobId" WHERE j.status = 'READY' AND a.content IS NOT NULL)$n$,
     $s$UPDATE report_export_artifacts a SET content = NULL, "purgedAt" = clock_timestamp() FROM report_export_jobs j WHERE j.id = a."jobId" AND j.status = 'READY' AND a.content IS NOT NULL$s$),
  ('Y07 xwk swap the bytes of a stored file',         'xwk', 'integ', $n$EXISTS (SELECT 1 FROM report_export_artifacts WHERE content IS NOT NULL)$n$,
     $s$UPDATE report_export_artifacts SET content = 'forged'::bytea WHERE content IS NOT NULL$s$),
  ('Y08 xwk fail a READY job',                        'xwk', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs WHERE status = 'READY')$n$,
     $s$UPDATE report_export_jobs SET status = 'FAILED', "failureCode" = 'SOURCE_QUERY_FAILED', "contentSha256" = NULL, version = version + 1 WHERE status = 'READY'$s$),
  -- ── runtime: privilege denials ───────────────────────────────────────────────────────────────────────────────
  ('A01 app open a ticket (no intake, D-35)',         'app', 'priv', NULL, $s$INSERT INTO support_tickets (id) VALUES (gen_random_uuid())$s$),
  ('A02 app rewrite a ticket subject',                'app', 'priv', NULL, $s$UPDATE support_tickets SET subject = 'x'$s$),
  ('A03 app move a ticket to another investor',       'app', 'priv', NULL, $s$UPDATE support_tickets SET "investorUserId" = "investorUserId"$s$),
  ('A04 app edit a support message',                  'app', 'priv', NULL, $s$UPDATE support_messages SET body = 'x'$s$),
  ('A05 app DELETE internal notes',                   'app', 'priv', NULL, $s$DELETE FROM support_internal_notes$s$),
  ('A06 app rewrite a ticket event',                  'app', 'priv', NULL, $s$UPDATE support_ticket_events SET reason = 'x'$s$),
  ('A07 app extend a download window',                'app', 'priv', NULL, $s$UPDATE document_access_grants SET "expiresAt" = "expiresAt" + interval '1 day'$s$),
  ('A08 app DELETE document grants',                  'app', 'priv', NULL, $s$DELETE FROM document_access_grants$s$),
  ('A09 app move an export job',                      'app', 'priv', NULL, $s$UPDATE report_export_jobs SET status = 'READY'$s$),
  ('A10 app store an artifact',                       'app', 'priv', NULL, $s$INSERT INTO report_export_artifacts ("jobId") VALUES (gen_random_uuid())$s$),
  ('A11 app swap artifact bytes',                     'app', 'priv', NULL, $s$UPDATE report_export_artifacts SET content = 'x'::bytea$s$),
  ('A12 app DELETE retrievals (reset the count)',     'app', 'priv', NULL, $s$DELETE FROM report_export_retrievals$s$),
  ('A13 app TRUNCATE retrievals',                     'app', 'priv', NULL, $s$TRUNCATE report_export_retrievals$s$),
  ('A14 app rewrite a settings version',              'app', 'priv', NULL, $s$UPDATE admin_setting_versions SET settings = '{}'::jsonb$s$),
  ('A15 app DELETE settings versions',                'app', 'priv', NULL, $s$DELETE FROM admin_setting_versions$s$),
  -- ── runtime: custody refusals (it holds INSERT / column UPDATE for its real job) ──────────────────────────────
  ('G01 app forge a VIEW grant (no evidence)',        'app', 'guard', $n$EXISTS (SELECT 1 FROM staff_accounts WHERE status::text = 'ACTIVE')$n$,
     $s$INSERT INTO document_access_grants (id, "documentFamily", "documentId", kind, "staffId", "sessionId", "issuedAt", "expiresAt", "urlExpiresAt")
        SELECT gen_random_uuid(), 'INDIVIDUAL_KYC', gen_random_uuid(), 'VIEW', s.id, gen_random_uuid(), clock_timestamp(), clock_timestamp() + interval '50 seconds', clock_timestamp() + interval '50 seconds'
          FROM staff_accounts s WHERE s.status::text = 'ACTIVE' LIMIT 1$s$),
  ('G02 app replay a DOWNLOAD grant''s evidence',      'app', 'guard', $n$EXISTS (SELECT 1 FROM document_access_grants WHERE kind = 'DOWNLOAD')$n$,
     $s$INSERT INTO document_access_grants (id, "documentFamily", "documentId", kind, "staffId", "sessionId", "downloadRequestId", "approvalRequestId", "issuedAt", "expiresAt", "authzEvidence")
        SELECT gen_random_uuid(), g."documentFamily", g."documentId", 'DOWNLOAD', g."staffId", g."sessionId", gen_random_uuid(), gen_random_uuid(), clock_timestamp(), clock_timestamp() + interval '10 minutes', g."authzEvidence"
          FROM document_access_grants g WHERE g.kind = 'DOWNLOAD' LIMIT 1$s$),
  ('G03 app redeem a download (no evidence)',         'app', 'guard', $n$EXISTS (SELECT 1 FROM document_access_grants WHERE kind = 'DOWNLOAD' AND "redeemedAt" IS NULL AND "expiresAt" > clock_timestamp() + interval '1 minute')$n$,
     $s$UPDATE document_access_grants SET "redeemedAt" = clock_timestamp(), "redeemedSessionId" = "sessionId", "urlExpiresAt" = clock_timestamp() + interval '30 seconds', "authzEvidence" = NULL
         WHERE kind = 'DOWNLOAD' AND "redeemedAt" IS NULL AND "expiresAt" > clock_timestamp() + interval '1 minute'$s$),
  ('G04 app reassign a ticket (no evidence)',         'app', 'guard', $n$EXISTS (SELECT 1 FROM support_tickets WHERE status <> 'CLOSED')$n$,
     $s$UPDATE support_tickets SET "assigneeStaffId" = NULL, version = version + 1, "authzEvidence" = NULL WHERE status <> 'CLOSED'$s$),
  ('G05 app replay a ticket''s evidence',              'app', 'guard', $n$EXISTS (SELECT 1 FROM support_tickets WHERE status <> 'CLOSED' AND "authzEvidence" IS NOT NULL)$n$,
     $s$UPDATE support_tickets SET status = 'RESOLVED', version = version + 1 WHERE status <> 'CLOSED' AND "authzEvidence" IS NOT NULL$s$),
  ('G06 app staff reply without evidence',            'app', 'guard', $n$EXISTS (SELECT 1 FROM support_messages WHERE "authorKind" = 'STAFF')$n$,
     $s$INSERT INTO support_messages (id, "ticketId", "authorKind", "authorStaffId", body, "idempotencyKey", "requestHash")
        SELECT gen_random_uuid(), m."ticketId", 'STAFF', m."authorStaffId", 'forged reply', 'neg_' || md5(random()::text), m."requestHash" FROM support_messages m WHERE m."authorKind" = 'STAFF' LIMIT 1$s$),
  ('G07 app forge an investor message (D-35)',        'app', 'guard', $n$EXISTS (SELECT 1 FROM support_tickets)$n$,
     $s$INSERT INTO support_messages (id, "ticketId", "authorKind", body) SELECT gen_random_uuid(), t.id, 'INVESTOR', 'forged investor message' FROM support_tickets t LIMIT 1$s$),
  ('G08 app replay a note''s evidence',                'app', 'guard', $n$EXISTS (SELECT 1 FROM support_internal_notes)$n$,
     $s$INSERT INTO support_internal_notes (id, "ticketId", "authorStaffId", body, "idempotencyKey", "requestHash", "authzEvidence")
        SELECT gen_random_uuid(), n."ticketId", n."authorStaffId", n.body, 'neg_' || md5(random()::text), n."requestHash", n."authzEvidence" FROM support_internal_notes n LIMIT 1$s$),
  ('G09 app ticket event without evidence',           'app', 'guard', $n$EXISTS (SELECT 1 FROM support_ticket_events)$n$,
     $s$INSERT INTO support_ticket_events (id, "ticketId", action, "actorStaffId", "fromValue", "toValue", reason, "idempotencyKey", "requestHash", "ticketVersion")
        SELECT gen_random_uuid(), e."ticketId", e.action, e."actorStaffId", e."fromValue", e."toValue", e.reason, 'neg_' || md5(random()::text), e."requestHash", e."ticketVersion" + 1000
          FROM support_ticket_events e LIMIT 1$s$),
  ('G10 app replay an export job''s evidence',         'app', 'guard', $n$EXISTS (SELECT 1 FROM report_export_jobs)$n$,
     $s$INSERT INTO report_export_jobs (id, kind, "reportKey", parameters, "requestedByStaffId", "approvalRequestId", "approvedByStaffId", "retentionHours", "authzEvidence")
        SELECT gen_random_uuid(), j.kind, j."reportKey", j.parameters, j."requestedByStaffId", j."approvalRequestId", j."approvedByStaffId", j."retentionHours", j."authzEvidence" FROM report_export_jobs j LIMIT 1$s$),
  ('G11 app export job without an approval',          'app', 'guard', $n$EXISTS (SELECT 1 FROM staff_accounts WHERE status::text = 'ACTIVE')$n$,
     $s$INSERT INTO report_export_jobs (id, kind, parameters, "requestedByStaffId", "approvalRequestId", "approvedByStaffId", "retentionHours")
        SELECT gen_random_uuid(), 'AUDIT', '{"from":"2026-01-01","to":"2026-01-02"}'::jsonb, s.id, gen_random_uuid(), gen_random_uuid(), 24 FROM staff_accounts s WHERE s.status::text = 'ACTIVE' LIMIT 1$s$),
  ('G12 app retrieve a READY export (no evidence)',   'app', 'guard', $n$EXISTS (SELECT 1 FROM report_export_jobs j WHERE j.status = 'READY' AND j."expiresAt" > clock_timestamp() AND (SELECT count(*) FROM report_export_retrievals r WHERE r."jobId" = j.id) < 3)$n$,
     $s$INSERT INTO report_export_retrievals (id, "jobId", "staffId", "sessionId")
        SELECT gen_random_uuid(), j.id, j."requestedByStaffId", gen_random_uuid() FROM report_export_jobs j
         WHERE j.status = 'READY' AND j."expiresAt" > clock_timestamp() AND (SELECT count(*) FROM report_export_retrievals r WHERE r."jobId" = j.id) < 3 LIMIT 1$s$),
  ('G13 app replay a settings version''s evidence',    'app', 'guard', $n$EXISTS (SELECT 1 FROM admin_setting_versions)$n$,
     $s$INSERT INTO admin_setting_versions (id, section, "versionNo", settings, "approvalRequestId", "requestedByStaffId", "approvedByStaffId", "authzEvidence")
        SELECT gen_random_uuid(), v.section, v."versionNo" + 1, v.settings, gen_random_uuid(), v."requestedByStaffId", v."approvedByStaffId", v."authzEvidence"
          FROM admin_setting_versions v WHERE v."versionNo" = (SELECT max(w."versionNo") FROM admin_setting_versions w WHERE w.section = v.section) LIMIT 1$s$),
  -- Distinct staff let this probe reach the custody guard rather than the earlier M32 same-actor policy trigger.
  ('G14 app weaken a security floor (no approval)',   'app', 'guard', $n$EXISTS (SELECT 1 FROM staff_accounts m JOIN staff_accounts c ON c.id <> m.id WHERE m.status::text = 'ACTIVE' AND c.status::text = 'ACTIVE')$n$,
     $s$INSERT INTO admin_setting_versions (id, section, "versionNo", settings, "approvalRequestId", "requestedByStaffId", "approvedByStaffId")
        SELECT gen_random_uuid(), 'security', COALESCE((SELECT max("versionNo") FROM admin_setting_versions WHERE section = 'security'), 0) + 1,
               '{"schemaVersion":1,"idleTimeoutMinutes":15,"absoluteTimeoutHours":8}'::jsonb, gen_random_uuid(), m.id, c.id
          FROM staff_accounts m JOIN staff_accounts c ON c.id <> m.id WHERE m.status::text = 'ACTIVE' AND c.status::text = 'ACTIVE' LIMIT 1$s$),
  -- The original same-staff forgery now tests the M32 trigger separately, requiring its exact refusal.
  ('G15 app same-actor settings without approval',    'app', 'single_actor', $n$EXISTS (SELECT 1 FROM staff_accounts WHERE status::text = 'ACTIVE')$n$,
     $s$INSERT INTO admin_setting_versions (id, section, "versionNo", settings, "approvalRequestId", "requestedByStaffId", "approvedByStaffId")
        SELECT gen_random_uuid(), 'security', COALESCE((SELECT max("versionNo") FROM admin_setting_versions WHERE section = 'security'), 0) + 1,
               '{"schemaVersion":1,"idleTimeoutMinutes":15,"absoluteTimeoutHours":8}'::jsonb, gen_random_uuid(), s.id, s.id FROM staff_accounts s WHERE s.status::text = 'ACTIVE' LIMIT 1$s$),
  -- ── runtime: invariant refusals (the database, not the caller, enforces windows / counts / finality) ───────────
  ('I01 app redeem a download twice',                 'app', 'integ', $n$EXISTS (SELECT 1 FROM document_access_grants WHERE kind = 'DOWNLOAD' AND "redeemedAt" IS NOT NULL)$n$,
     $s$UPDATE document_access_grants SET "redeemedAt" = clock_timestamp(), "urlExpiresAt" = clock_timestamp() + interval '30 seconds' WHERE kind = 'DOWNLOAD' AND "redeemedAt" IS NOT NULL$s$),
  ('I02 app redeem a VIEW grant',                     'app', 'integ', $n$EXISTS (SELECT 1 FROM document_access_grants WHERE kind = 'VIEW')$n$,
     $s$UPDATE document_access_grants SET "redeemedAt" = clock_timestamp(), "redeemedSessionId" = "sessionId", "urlExpiresAt" = clock_timestamp() + interval '30 seconds' WHERE kind = 'VIEW'$s$),
  ('I03 app retrieve another staff member''s export', 'app', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs j WHERE j.status = 'READY' AND j."expiresAt" > clock_timestamp() AND (SELECT count(*) FROM report_export_retrievals r WHERE r."jobId" = j.id) < 3)$n$,
     $s$INSERT INTO report_export_retrievals (id, "jobId", "staffId", "sessionId")
        SELECT gen_random_uuid(), j.id, j."approvedByStaffId", gen_random_uuid() FROM report_export_jobs j
         WHERE j.status = 'READY' AND j."expiresAt" > clock_timestamp() AND (SELECT count(*) FROM report_export_retrievals r WHERE r."jobId" = j.id) < 3 LIMIT 1$s$),
  ('I04 app retrieve a non-READY export',             'app', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs WHERE status <> 'READY')$n$,
     $s$INSERT INTO report_export_retrievals (id, "jobId", "staffId", "sessionId") SELECT gen_random_uuid(), j.id, j."requestedByStaffId", gen_random_uuid() FROM report_export_jobs j WHERE j.status <> 'READY' LIMIT 1$s$),
  ('I05 app a 4th retrieval',                         'app', 'integ', $n$EXISTS (SELECT 1 FROM report_export_jobs j WHERE (SELECT count(*) FROM report_export_retrievals r WHERE r."jobId" = j.id) >= 3)$n$,
     $s$INSERT INTO report_export_retrievals (id, "jobId", "staffId", "sessionId")
        SELECT gen_random_uuid(), j.id, j."requestedByStaffId", gen_random_uuid() FROM report_export_jobs j WHERE (SELECT count(*) FROM report_export_retrievals r WHERE r."jobId" = j.id) >= 3 LIMIT 1$s$),
  ('I06 app reopen a CLOSED ticket',                  'app', 'integ', $n$EXISTS (SELECT 1 FROM support_tickets WHERE status = 'CLOSED')$n$,
     $s$UPDATE support_tickets SET status = 'OPEN', version = version + 1 WHERE status = 'CLOSED'$s$),
  ('I07 app skip a ticket version',                   'app', 'integ', $n$EXISTS (SELECT 1 FROM support_tickets WHERE status <> 'CLOSED')$n$,
     $s$UPDATE support_tickets SET version = version + 2 WHERE status <> 'CLOSED'$s$),
  ('I08 app de-escalate a ticket',                    'app', 'integ', $n$EXISTS (SELECT 1 FROM support_tickets WHERE "escalationLevel" IS NOT NULL AND status <> 'CLOSED')$n$,
     $s$UPDATE support_tickets SET "escalationLevel" = NULL, version = version + 1 WHERE "escalationLevel" IS NOT NULL AND status <> 'CLOSED'$s$),
  ('I09 app settings version out of sequence',        'app', 'integ', $n$EXISTS (SELECT 1 FROM admin_setting_versions)$n$,
     $s$INSERT INTO admin_setting_versions (id, section, "versionNo", settings, "approvalRequestId", "requestedByStaffId", "approvedByStaffId")
        SELECT gen_random_uuid(), v.section, v."versionNo", v.settings, gen_random_uuid(), v."requestedByStaffId", v."approvedByStaffId" FROM admin_setting_versions v LIMIT 1$s$),
  -- ── admin CLI / auditor / provisioner: no A8/A9 table access at all ──────────────────────────────────────────
  ('C01 cli SELECT support messages',                 'cli', 'priv', NULL, $s$SELECT count(*) FROM support_messages$s$),
  ('C02 cli SELECT internal notes',                   'cli', 'priv', NULL, $s$SELECT count(*) FROM support_internal_notes$s$),
  ('C03 cli SELECT export artifacts',                 'cli', 'priv', NULL, $s$SELECT count(*) FROM report_export_artifacts$s$),
  ('C04 cli INSERT a settings version',               'cli', 'priv', NULL, $s$INSERT INTO admin_setting_versions (id) VALUES (gen_random_uuid())$s$),
  ('C05 cli INSERT a document grant',                 'cli', 'priv', NULL, $s$INSERT INTO document_access_grants (id) VALUES (gen_random_uuid())$s$),
  ('D01 aud SELECT support messages',                 'aud', 'priv', NULL, $s$SELECT count(*) FROM support_messages$s$),
  ('D02 aud SELECT export artifacts',                 'aud', 'priv', NULL, $s$SELECT count(*) FROM report_export_artifacts$s$),
  ('D03 aud SELECT document grants',                  'aud', 'priv', NULL, $s$SELECT count(*) FROM document_access_grants$s$),
  ('E01 prov SELECT internal notes',                  'prov', 'priv', NULL, $s$SELECT count(*) FROM support_internal_notes$s$),
  ('E02 prov INSERT an export job',                   'prov', 'priv', NULL, $s$INSERT INTO report_export_jobs (id) VALUES (gen_random_uuid())$s$),
  ('E03 prov SELECT settings versions',               'prov', 'priv', NULL, $s$SELECT count(*) FROM admin_setting_versions$s$);

DO $$
DECLARE
  n record; ok int := 0; skipped int := 0; bad text[] := '{}'; has_rows boolean;
  grant_denial constant text := '^(permission denied|must be owner|must be a member|permission denied to set role)';
BEGIN
  FOR n IN SELECT * FROM sf_neg89 WHERE who = current_setting('starfetch.as') ORDER BY id LOOP
    IF n.needs IS NOT NULL THEN
      EXECUTE 'SELECT ' || n.needs INTO has_rows;
      IF NOT has_rows THEN skipped := skipped + 1; RAISE NOTICE 'SKIP %: precondition not met (an UPDATE of zero rows proves nothing)', n.id; CONTINUE; END IF;
    END IF;
    BEGIN
      EXECUTE n.stmt;
      bad := bad || format('%s: ALLOWED', n.id);
      RAISE NOTICE 'FAIL %: statement was ALLOWED', n.id;
    EXCEPTION
      WHEN insufficient_privilege THEN
        IF n.kind = 'priv' AND SQLERRM ~* grant_denial THEN ok := ok + 1; RAISE NOTICE 'PASS %: denied by grants (42501)', n.id;
        ELSIF n.kind = 'guard' AND SQLERRM ~ '^AUTHZ_' THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by the custody guard (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSIF n.kind = 'single_actor' AND SQLERRM = 'Admin setting versions require independent staff unless the signed Super Admin single-actor policy applies' THEN
          ok := ok + 1; RAISE NOTICE 'PASS %: refused by the exact M32 single-actor policy (42501)', n.id;
        ELSIF n.kind = 'integ' AND SQLERRM !~* grant_denial AND SQLERRM !~ '^AUTHZ_' THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by an integrity trigger (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSE bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), unexpected refusal kind', n.id, SQLSTATE, SQLERRM;
        END IF;
      WHEN OTHERS THEN
        IF n.kind = 'integ' AND SQLSTATE IN ('55000', '23514', 'P0001') THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by an invariant (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSE bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), not the expected refusal', n.id, SQLSTATE, SQLERRM;
        END IF;
    END;
  END LOOP;

  -- ── export worker identity catalog checks (as=xwk) ─────────────────────────────────────────────────────────────
  IF current_setting('starfetch.as') = 'xwk' THEN
    DECLARE
      got text; want text; x text;
    BEGIN
      SELECT string_agg(table_name || ':' || privilege_type, ',' ORDER BY table_name, privilege_type) INTO got
        FROM information_schema.table_privileges WHERE grantee = current_user AND table_schema = 'public';
      want := 'admin_audit_events:INSERT,admin_audit_events:SELECT,report_export_artifacts:INSERT,report_export_artifacts:SELECT,report_export_jobs:SELECT';
      IF got IS DISTINCT FROM want THEN bad := bad || format('K01 table grants: %s', got); RAISE NOTICE 'FAIL K01: table grants differ: %', got;
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K01: exact table grant set (5 entries)'; END IF;
      SELECT string_agg(c.table_name || '.' || c.privilege_type || '(' || c.column_name || ')', ',' ORDER BY c.table_name, c.privilege_type, c.column_name) INTO got
        FROM information_schema.column_privileges c
       WHERE c.grantee = current_user AND c.table_schema = 'public'
         AND NOT EXISTS (SELECT 1 FROM information_schema.table_privileges t WHERE t.grantee = c.grantee AND t.table_schema = 'public'
                          AND t.table_name = c.table_name AND t.privilege_type = c.privilege_type);
      want := 'admin_approval_requests.SELECT(action),admin_approval_requests.SELECT(checkerStaffId),admin_approval_requests.SELECT(createdAt),admin_approval_requests.SELECT(decidedAt),'
           || 'admin_approval_requests.SELECT(id),admin_approval_requests.SELECT(makerStaffId),admin_approval_requests.SELECT(status),admin_approval_requests.SELECT(targetType),'
           || 'investment_accounts.SELECT(accountReference),investment_accounts.SELECT(activatedAt),investment_accounts.SELECT(closedAt),investment_accounts.SELECT(createdAt),'
           || 'investment_accounts.SELECT(currency),investment_accounts.SELECT(ownerKind),investment_accounts.SELECT(status),'
           || 'notification_deliveries.SELECT(channel),notification_deliveries.SELECT(queuedAt),notification_deliveries.SELECT(status),'
           || 'report_export_artifacts.UPDATE(content),report_export_artifacts.UPDATE(purgedAt),'
           || 'report_export_jobs.UPDATE(attempts),report_export_jobs.UPDATE(byteCount),report_export_jobs.UPDATE(completedAt),report_export_jobs.UPDATE(contentSha256),'
           || 'report_export_jobs.UPDATE(expiresAt),report_export_jobs.UPDATE(failureCode),report_export_jobs.UPDATE(leaseOwner),report_export_jobs.UPDATE(leaseUntil),'
           || 'report_export_jobs.UPDATE(rowCount),report_export_jobs.UPDATE(startedAt),report_export_jobs.UPDATE(status),report_export_jobs.UPDATE(version),'
           || 'staff_accounts.SELECT(createdAt),staff_accounts.SELECT(id),staff_accounts.SELECT(lastLoginAt),staff_accounts.SELECT(status),'
           || 'staff_mfa_factors.SELECT(staffAccountId),staff_mfa_factors.SELECT(status),'
           || 'staff_role_assignments.SELECT(roleKey),staff_role_assignments.SELECT(staffAccountId),staff_role_assignments.SELECT(status)';
      IF got IS DISTINCT FROM want THEN bad := bad || format('K02 column grants: %s', got); RAISE NOTICE 'FAIL K02: column grants differ: %', got;
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K02: exact column grant set'; END IF;
      SELECT string_agg(a, ',') INTO x FROM pg_roles r, LATERAL (VALUES (CASE WHEN r.rolsuper THEN 'SUPERUSER' END), (CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END),
          (CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END), (CASE WHEN r.rolcreatedb THEN 'CREATEDB' END), (CASE WHEN r.rolreplication THEN 'REPLICATION' END),
          (CASE WHEN r.rolinherit THEN 'INHERIT' END)) v(a) WHERE r.rolname = current_user AND a IS NOT NULL;
      IF x IS NOT NULL THEN bad := bad || format('K03 attributes: %s', x); RAISE NOTICE 'FAIL K03: role attributes %', x; ELSE ok := ok + 1; RAISE NOTICE 'PASS K03: no role attributes (NOINHERIT)'; END IF;
      IF EXISTS (SELECT 1 FROM pg_auth_members m
                  WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                     OR (m.roleid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                         AND NOT (m.member = (SELECT datdba FROM pg_database WHERE datname = current_database())
                                  AND m.grantor = 10::oid AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))) THEN
        bad := array_append(bad, 'K04 memberships'); RAISE NOTICE 'FAIL K04: unexpected role memberships exist';
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K04: no outbound or unexpected incoming memberships'; END IF;
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
                  WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND s.nspname !~ '^pg_(toast_)?temp_')
         OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) THEN
        bad := array_append(bad, 'K05 owns objects'); RAISE NOTICE 'FAIL K05: owns relations or functions';
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K05: owns no relations or functions'; END IF;
      IF has_schema_privilege(current_user, 'admin_authz', 'USAGE') OR has_schema_privilege(current_user, 'admin_authz', 'CREATE') OR has_schema_privilege(current_user, 'public', 'CREATE') THEN
        bad := array_append(bad, 'K06 schema privileges'); RAISE NOTICE 'FAIL K06: custody schema access or CREATE on public';
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K06: no custody schema access, no CREATE on public'; END IF;
      SELECT string_agg(c.relname, ',') INTO x FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
       WHERE c.relkind = 'S' AND s.nspname = 'public' AND (has_sequence_privilege(current_user, c.oid, 'USAGE') OR has_sequence_privilege(current_user, c.oid, 'UPDATE'));
      IF x IS NOT NULL THEN bad := bad || format('K07 sequences: %s', x); RAISE NOTICE 'FAIL K07: sequence privileges on %', x; ELSE ok := ok + 1; RAISE NOTICE 'PASS K07: no sequence privileges'; END IF;
      SELECT string_agg(s.nspname || '.' || p.proname, ',') INTO x FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE p.prosecdef AND p.prorettype <> 'trigger'::regtype AND s.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_schema_privilege(current_user, s.oid, 'USAGE') AND has_function_privilege(current_user, p.oid, 'EXECUTE');
      IF x IS NOT NULL THEN bad := bad || format('K08 secdef: %s', x); RAISE NOTICE 'FAIL K08: executable SECURITY DEFINER functions %', x; ELSE ok := ok + 1; RAISE NOTICE 'PASS K08: no executable SECURITY DEFINER function'; END IF;
    END;
  END IF;

  IF ok = 0 THEN RAISE EXCEPTION 'no checks ran for -v as=%', current_setting('starfetch.as'); END IF;
  IF array_length(bad, 1) IS NOT NULL THEN RAISE EXCEPTION 'A8A9_NEGATIVE_FAILED (%):%', array_length(bad, 1), E'\n  - ' || array_to_string(bad, E'\n  - '); END IF;
  RAISE NOTICE 'A8A9_NEGATIVE_OK: % refusals / catalog checks verified, % skipped for %', ok, skipped, current_user;
END
$$;
ROLLBACK;
