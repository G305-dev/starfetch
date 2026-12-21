-- =============================================================================
-- Starfetch Admin A7 — NEGATIVE verification of the notification / outbox trust boundary.
-- Run CONNECTED AS each restricted role (never as the owner):
--
--   psql "$NOTIFICATION_WORKER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v as=wrk  -f docs/admin/sql/ADMIN_A7_NEGATIVE.sql
--   psql "$APP_DATABASE_URL"                 -X -v ON_ERROR_STOP=1 -v as=app  -f docs/admin/sql/ADMIN_A7_NEGATIVE.sql
--   psql "$CLI_DATABASE_URL"                 -X -v ON_ERROR_STOP=1 -v as=cli  -f docs/admin/sql/ADMIN_A7_NEGATIVE.sql
--   psql "$AUDITOR_DATABASE_URL"             -X -v ON_ERROR_STOP=1 -v as=aud  -f docs/admin/sql/ADMIN_A7_NEGATIVE.sql
--   psql "$PROVISIONER_DATABASE_URL"         -X -v ON_ERROR_STOP=1 -v as=prov -f docs/admin/sql/ADMIN_A7_NEGATIVE.sql
--
-- Same method as ADMIN_A4A5_NEGATIVE.sql (which stays in force unchanged):
--   priv  — must be refused by the GRANTS (SQLSTATE 42501 without an AUTHZ_ prefix: insufficient privilege / not owner /
--           cannot SET ROLE).
--   guard — the role holds the table / column privilege it needs for its real job, so the refusal must come from a
--           database guard: the custody guard (42501 AUTHZ_*), an append-only / integrity trigger (55000 / 23514 / P0001)
--           or a CHECK (23514). Any other error (NOT NULL 23502, unknown column, syntax) is a FAIL — it would prove nothing.
-- A guard check that needs particular rows declares a `needs` predicate; when it is false the check is reported SKIP (an
-- UPDATE of zero rows proves nothing). The A7 e2e suite runs this file against populated tables and requires 0 skipped.
-- For `as=wrk` a catalog section additionally proves the worker identity is exactly the dedicated least-privileged role:
-- exact table / column grant set, no role attributes, no outbound or unexpected incoming memberships, no owned objects, no custody
-- schema access, no executable SECURITY DEFINER function outside trigger use, no sequence privileges, no CREATE on public.
-- Each attempt runs in its own subtransaction and the script ends with ROLLBACK: nothing persists. Prints PASS / FAIL /
-- SKIP per check and raises an exception if anything failed. Synthetic / staging use; it never commits.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?as}
\else
  DO $$ BEGIN RAISE EXCEPTION 'pass -v as=wrk|app|cli|aud|prov'; END $$;
\endif
SELECT set_config('starfetch.as', :'as', false) \gset sf_discard_
BEGIN;
CREATE TEMP TABLE sf_neg7 (id text, who text, kind text, needs text, stmt text) ON COMMIT DROP;
INSERT INTO sf_neg7 VALUES
  -- ── notification worker: privilege denials (money, staff credentials, custody, audit, content, approvals) ─────────
  ('W01 wrk SELECT ledger entries',                 'wrk', 'priv', NULL, $s$SELECT count(*) FROM ledger_entries$s$),
  ('W02 wrk INSERT a journal',                      'wrk', 'priv', NULL, $s$INSERT INTO ledger_journals (id) VALUES (gen_random_uuid())$s$),
  ('W03 wrk UPDATE a transaction amount',           'wrk', 'priv', NULL, $s$UPDATE financial_transactions SET "amountMinor" = 1$s$),
  ('W04 wrk UPDATE an investment',                  'wrk', 'priv', NULL, $s$UPDATE investments SET status = 'BOOKED'$s$),
  ('W05 wrk SELECT bank account records',           'wrk', 'priv', NULL, $s$SELECT count(*) FROM bank_account_records$s$),
  ('W06 wrk SELECT products',                       'wrk', 'priv', NULL, $s$SELECT count(*) FROM products$s$),
  ('W07 wrk SELECT staff sessions',                 'wrk', 'priv', NULL, $s$SELECT count(*) FROM staff_sessions$s$),
  ('W08 wrk SELECT staff MFA factors',              'wrk', 'priv', NULL, $s$SELECT count(*) FROM staff_mfa_factors$s$),
  ('W09 wrk SELECT staff recovery codes',           'wrk', 'priv', NULL, $s$SELECT count(*) FROM staff_recovery_codes$s$),
  ('W10 wrk SELECT staff role assignments',         'wrk', 'priv', NULL, $s$SELECT count(*) FROM staff_role_assignments$s$),
  ('W11 wrk SELECT approval requests',              'wrk', 'priv', NULL, $s$SELECT count(*) FROM admin_approval_requests$s$),
  ('W12 wrk INSERT an approval request',            'wrk', 'priv', NULL, $s$INSERT INTO admin_approval_requests (id) VALUES (gen_random_uuid())$s$),
  ('W13 wrk SELECT the audit chain',                'wrk', 'priv', NULL, $s$SELECT count(*) FROM admin_audit_events$s$),
  ('W14 wrk UPDATE the audit chain',                'wrk', 'priv', NULL, $s$UPDATE admin_audit_events SET "actorStaffId" = NULL$s$),
  ('W15 wrk SELECT custody evidence keys',          'wrk', 'priv', NULL, $s$SELECT count(*) FROM admin_authz.evidence_keys$s$),
  ('W16 wrk SELECT investor password hashes',       'wrk', 'priv', NULL, $s$SELECT "passwordHash" FROM users LIMIT 1$s$),
  ('W17 wrk UPDATE an investor e-mail',             'wrk', 'priv', NULL, $s$UPDATE users SET email = email$s$),
  ('W18 wrk SELECT investor sessions',              'wrk', 'priv', NULL, $s$SELECT count(*) FROM auth_sessions$s$),
  ('W19 wrk SELECT refresh tokens',                 'wrk', 'priv', NULL, $s$SELECT count(*) FROM refresh_tokens$s$),
  ('W20 wrk SELECT KYC profiles',                   'wrk', 'priv', NULL, $s$SELECT count(*) FROM individual_kyc_profiles$s$),
  ('W21 wrk UPDATE an account status',              'wrk', 'priv', NULL, $s$UPDATE investment_accounts SET status = 'ACTIVE'$s$),
  ('W22 wrk UPDATE approved template content',      'wrk', 'priv', NULL, $s$UPDATE notification_template_versions SET "bodyText" = 'x'$s$),
  ('W23 wrk UPDATE a template pointer',             'wrk', 'priv', NULL, $s$UPDATE notification_templates SET "activeVersionId" = NULL$s$),
  ('W24 wrk INSERT a template',                     'wrk', 'priv', NULL, $s$INSERT INTO notification_templates (id) VALUES (gen_random_uuid())$s$),
  ('W25 wrk INSERT a request version',              'wrk', 'priv', NULL, $s$INSERT INTO notification_request_versions (id) VALUES (gen_random_uuid())$s$),
  ('W26 wrk INSERT a settings version',             'wrk', 'priv', NULL, $s$INSERT INTO notification_settings_versions (id) VALUES (gen_random_uuid())$s$),
  ('W27 wrk INSERT a domain event',                 'wrk', 'priv', NULL, $s$INSERT INTO notification_events (id) VALUES (gen_random_uuid())$s$),
  ('W28 wrk UPDATE a request name',                 'wrk', 'priv', NULL, $s$UPDATE notification_requests SET name = 'x'$s$),
  ('W29 wrk UPDATE an approved version binding',    'wrk', 'priv', NULL, $s$UPDATE notification_requests SET "approvedVersionId" = NULL$s$),
  ('W30 wrk UPDATE a schedule',                     'wrk', 'priv', NULL, $s$UPDATE notification_requests SET "scheduledFor" = now()$s$),
  ('W31 wrk UPDATE a message recipient',            'wrk', 'priv', NULL, $s$UPDATE notification_messages SET "recipientUserId" = NULL$s$),
  ('W32 wrk DELETE messages',                       'wrk', 'priv', NULL, $s$DELETE FROM notification_messages$s$),
  ('W33 wrk DELETE deliveries',                     'wrk', 'priv', NULL, $s$DELETE FROM notification_deliveries$s$),
  ('W34 wrk TRUNCATE attempts',                     'wrk', 'priv', NULL, $s$TRUNCATE notification_delivery_attempts$s$),
  ('W35 wrk INSERT marketing consent',              'wrk', 'priv', NULL, $s$INSERT INTO marketing_consent_events (id) VALUES (gen_random_uuid())$s$),
  ('W36 wrk mark an in-app delivery READ',          'wrk', 'priv', NULL, $s$UPDATE notification_deliveries SET "readAt" = now()$s$),
  ('W37 wrk CREATE a table in public',              'wrk', 'priv', NULL, $s$CREATE TABLE public.sf_neg7_probe (x int)$s$),
  ('W38 wrk DISABLE the outbox triggers',           'wrk', 'priv', NULL, $s$ALTER TABLE notification_deliveries DISABLE TRIGGER USER$s$),
  ('W39 wrk SET ROLE to the runtime role',          'wrk', 'priv', NULL, $s$SET ROLE starfetch_app$s$),
  ('W40 wrk SET ROLE to the custody role',          'wrk', 'priv', NULL, $s$SET ROLE starfetch_authz$s$),
  ('W41 wrk call a custody function',               'wrk', 'priv', NULL, $s$SELECT admin_authz.a7_is_worker()$s$),
  ('W42 wrk SELECT joint invitations',              'wrk', 'priv', NULL, $s$SELECT count(*) FROM joint_account_invitations$s$),
  -- ── notification worker: guard refusals on populated outbox tables (it holds the column privileges) ──────────────
  ('G01 wrk reopen a terminal e-mail delivery',     'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_deliveries WHERE channel = 'EMAIL' AND status IN ('ACCEPTED', 'FAILED', 'UNCERTAIN', 'SUPPRESSED'))$n$,
     $s$UPDATE notification_deliveries SET status = 'QUEUED', "nextAttemptAt" = now() WHERE channel = 'EMAIL' AND status IN ('ACCEPTED', 'FAILED', 'UNCERTAIN', 'SUPPRESSED')$s$),
  ('G02 wrk accept without a claim (QUEUED)',       'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_deliveries WHERE channel = 'EMAIL' AND status IN ('QUEUED', 'RETRYING'))$n$,
     $s$UPDATE notification_deliveries SET status = 'ACCEPTED', "acceptedAt" = now(), "nextAttemptAt" = NULL WHERE channel = 'EMAIL' AND status IN ('QUEUED', 'RETRYING')$s$),
  ('G03 wrk reset an attempt counter',              'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_deliveries WHERE "attemptCount" > 0)$n$,
     $s$UPDATE notification_deliveries SET "attemptCount" = 0 WHERE "attemptCount" > 0$s$),
  ('G04 wrk move an in-app delivery',               'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_deliveries WHERE channel = 'IN_APP')$n$,
     $s$UPDATE notification_deliveries SET status = 'CANCELLED', "cancelledAt" = now() WHERE channel = 'IN_APP'$s$),
  ('G05 wrk forge a request message',               'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_messages WHERE "requestId" IS NOT NULL)$n$,
     $s$INSERT INTO notification_messages (id, "requestId", "requestVersionId", "recipientKind", "recipientUserId", category, "templateVersionId", "contentHash", variables, "dedupeKey")
        SELECT gen_random_uuid(), m."requestId", m."requestVersionId", 'INVESTOR', m."recipientUserId", m.category, m."templateVersionId", m."contentHash", m.variables, m."dedupeKey" || ':forged'
          FROM notification_messages m WHERE m."requestId" IS NOT NULL LIMIT 1$s$),
  ('G06 wrk forge an ACCEPTED delivery',            'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_messages)$n$,
     $s$INSERT INTO notification_deliveries (id, "messageId", channel, status, "acceptedAt", "attemptCount") SELECT gen_random_uuid(), m.id, 'EMAIL', 'ACCEPTED', now(), 1 FROM notification_messages m LIMIT 1$s$),
  ('G07 wrk reset a completed recipient count',     'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_requests WHERE status = 'COMPLETED')$n$,
     $s$UPDATE notification_requests SET "recipientCount" = 0 WHERE status = 'COMPLETED'$s$),
  ('G08 wrk revive a completed request',            'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_requests WHERE status = 'COMPLETED')$n$,
     $s$UPDATE notification_requests SET status = 'DISPATCHING', "fanoutCompletedAt" = NULL WHERE status = 'COMPLETED'$s$),
  ('G09 wrk widen a frozen recipient limit',        'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_requests WHERE "fanoutRecipientLimit" IS NOT NULL)$n$,
     $s$UPDATE notification_requests SET "fanoutRecipientLimit" = "fanoutRecipientLimit" + 1000000 WHERE "fanoutRecipientLimit" IS NOT NULL$s$),
  ('G10 wrk release a held dispatch',               'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_requests WHERE "fanoutHoldReason" IS NOT NULL)$n$,
     $s$UPDATE notification_requests SET "fanoutHoldReason" = NULL, "fanoutHeldAt" = NULL WHERE "fanoutHoldReason" IS NOT NULL$s$),
  ('G11 wrk revive a cancelled request',            'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_requests WHERE status = 'CANCELLED')$n$,
     $s$UPDATE notification_requests SET status = 'SCHEDULED' WHERE status = 'CANCELLED'$s$),
  ('G12 wrk rewrite a finished attempt',            'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_delivery_attempts WHERE outcome IS NOT NULL)$n$,
     $s$UPDATE notification_delivery_attempts SET outcome = 'ACCEPTED', "errorCode" = NULL WHERE outcome IS NOT NULL$s$),
  ('G13 wrk forge an attempt outside a claim',      'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_deliveries WHERE channel = 'EMAIL' AND status <> 'SENDING')$n$,
     $s$INSERT INTO notification_delivery_attempts (id, "deliveryId", "attemptNo", "leaseToken", "workerRunId", "startedAt")
        SELECT gen_random_uuid(), d.id, d."attemptCount" + 1, gen_random_uuid(), 'neg-a7', now() FROM notification_deliveries d WHERE d.channel = 'EMAIL' AND d.status <> 'SENDING' LIMIT 1$s$),
  ('G14 wrk move a cursor backwards',               'wrk', 'guard', $n$EXISTS (SELECT 1 FROM notification_requests WHERE "fanoutCursor" IS NOT NULL)$n$,
     $s$UPDATE notification_requests SET "fanoutCursor" = '00000000-0000-0000-0000-000000000000' WHERE "fanoutCursor" IS NOT NULL$s$),
  -- ── runtime app: A7 privilege denials and guard refusals ──────────────────────────────────────────────────────
  ('A01 app INSERT a delivery attempt',             'app', 'priv', NULL, $s$INSERT INTO notification_delivery_attempts (id) VALUES (gen_random_uuid())$s$),
  ('A02 app UPDATE template content',               'app', 'priv', NULL, $s$UPDATE notification_template_versions SET "bodyText" = 'x'$s$),
  ('A03 app DELETE messages',                       'app', 'priv', NULL, $s$DELETE FROM notification_messages$s$),
  ('A04 app TRUNCATE events',                       'app', 'priv', NULL, $s$TRUNCATE notification_events$s$),
  ('A05 app UPDATE dispatch progress',              'app', 'priv', NULL, $s$UPDATE notification_requests SET "recipientCount" = 0$s$),
  ('A06 app UPDATE a delivery lease',               'app', 'priv', NULL, $s$UPDATE notification_deliveries SET "leaseToken" = gen_random_uuid()$s$),
  ('A07 app mark an e-mail ACCEPTED',               'app', 'guard', $n$EXISTS (SELECT 1 FROM notification_deliveries WHERE channel = 'EMAIL')$n$,
     $s$UPDATE notification_deliveries SET status = 'ACCEPTED' WHERE channel = 'EMAIL'$s$),
  ('A08 app record GRANTED marketing consent',      'app', 'guard', $n$EXISTS (SELECT 1 FROM users WHERE role::text = 'INVESTOR')$n$,
     $s$INSERT INTO marketing_consent_events (id, "userId", status, source) SELECT gen_random_uuid(), u.id, 'GRANTED', 'INVESTOR_SETTINGS' FROM users u WHERE u.role::text = 'INVESTOR' LIMIT 1$s$),
  ('A09 app create a request message',              'app', 'guard', $n$EXISTS (SELECT 1 FROM notification_messages WHERE "requestId" IS NOT NULL)$n$,
     $s$INSERT INTO notification_messages (id, "requestId", "requestVersionId", "recipientKind", "recipientUserId", category, "templateVersionId", "contentHash", variables, "dedupeKey")
        SELECT gen_random_uuid(), m."requestId", m."requestVersionId", 'INVESTOR', m."recipientUserId", m.category, m."templateVersionId", m."contentHash", m.variables, m."dedupeKey" || ':app'
          FROM notification_messages m WHERE m."requestId" IS NOT NULL LIMIT 1$s$),
  ('A10 app complete a request without evidence',   'app', 'guard', $n$EXISTS (SELECT 1 FROM notification_requests WHERE status <> 'COMPLETED')$n$,
     $s$UPDATE notification_requests SET status = 'COMPLETED' WHERE status <> 'COMPLETED'$s$),
  ('A11 app un-approve an approved template',       'app', 'guard', $n$EXISTS (SELECT 1 FROM notification_template_versions WHERE status = 'APPROVED')$n$,
     $s$UPDATE notification_template_versions SET status = 'DRAFT', "approvedAt" = NULL, "approvalRequestId" = NULL WHERE status = 'APPROVED'$s$),
  ('A12 app rewrite a consent event',               'app', 'priv', NULL, $s$UPDATE marketing_consent_events SET status = 'GRANTED'$s$),
  -- ── admin CLI / auditor / provisioner: no A7 table access at all ─────────────────────────────────────────────
  ('C01 cli SELECT messages',                       'cli', 'priv', NULL, $s$SELECT count(*) FROM notification_messages$s$),
  ('C02 cli INSERT a delivery',                     'cli', 'priv', NULL, $s$INSERT INTO notification_deliveries (id) VALUES (gen_random_uuid())$s$),
  ('C03 cli UPDATE a request',                      'cli', 'priv', NULL, $s$UPDATE notification_requests SET status = 'COMPLETED'$s$),
  ('C04 cli SELECT consent events',                 'cli', 'priv', NULL, $s$SELECT count(*) FROM marketing_consent_events$s$),
  ('D01 aud SELECT messages',                       'aud', 'priv', NULL, $s$SELECT count(*) FROM notification_messages$s$),
  ('D02 aud SELECT deliveries',                     'aud', 'priv', NULL, $s$SELECT count(*) FROM notification_deliveries$s$),
  ('D03 aud INSERT a template',                     'aud', 'priv', NULL, $s$INSERT INTO notification_templates (id) VALUES (gen_random_uuid())$s$),
  ('E01 prov SELECT messages',                      'prov', 'priv', NULL, $s$SELECT count(*) FROM notification_messages$s$),
  ('E02 prov INSERT a request',                     'prov', 'priv', NULL, $s$INSERT INTO notification_requests (id) VALUES (gen_random_uuid())$s$),
  ('E03 prov UPDATE a delivery',                    'prov', 'priv', NULL, $s$UPDATE notification_deliveries SET status = 'ACCEPTED'$s$);

DO $$
DECLARE
  n record; ok int := 0; skipped int := 0; bad text[] := '{}'; has_rows boolean;
BEGIN
  FOR n IN SELECT * FROM sf_neg7 WHERE who = current_setting('starfetch.as') ORDER BY id LOOP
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
        IF n.kind = 'priv' AND SQLERRM !~ '^AUTHZ_' THEN ok := ok + 1; RAISE NOTICE 'PASS %: denied by grants (42501)', n.id;
        ELSIF n.kind = 'guard' AND SQLERRM ~ '^AUTHZ_' THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by the guard (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSE bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), unexpected refusal kind', n.id, SQLSTATE, SQLERRM;
        END IF;
      WHEN OTHERS THEN
        IF n.kind = 'guard' AND SQLSTATE IN ('55000', '23514', 'P0001') THEN ok := ok + 1; RAISE NOTICE 'PASS %: refused by the guard (%: %)', n.id, SQLSTATE, left(SQLERRM, 90);
        ELSE bad := bad || format('%s: %s %s', n.id, SQLSTATE, SQLERRM); RAISE NOTICE 'FAIL %: % (%), not the expected refusal', n.id, SQLSTATE, SQLERRM;
        END IF;
    END;
  END LOOP;

  -- ── worker identity catalog checks (as=wrk) ───────────────────────────────────────────────────────────────────
  IF current_setting('starfetch.as') = 'wrk' THEN
    DECLARE
      got text; want text; x text;
    BEGIN
      -- Exact table-level grant set.
      SELECT string_agg(table_name || ':' || privilege_type, ',' ORDER BY table_name, privilege_type) INTO got
        FROM information_schema.table_privileges WHERE grantee = current_user AND table_schema = 'public';
      want := 'marketing_consent_events:SELECT,notification_deliveries:INSERT,notification_deliveries:SELECT,notification_delivery_attempts:INSERT,'
           || 'notification_delivery_attempts:SELECT,notification_messages:INSERT,notification_messages:SELECT,notification_request_versions:SELECT,'
           || 'notification_requests:SELECT,notification_settings_versions:SELECT,notification_template_versions:SELECT,notification_templates:SELECT';
      IF got IS DISTINCT FROM want THEN bad := bad || format('K01 table grants: %s', got); RAISE NOTICE 'FAIL K01: table grants differ: %', got;
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K01: exact table grant set (% entries)', array_length(string_to_array(want, ','), 1); END IF;
      -- Exact column-level grants outside the full-table grants.
      SELECT string_agg(c.table_name || '.' || c.privilege_type || '(' || c.column_name || ')', ',' ORDER BY c.table_name, c.privilege_type, c.column_name) INTO got
        FROM information_schema.column_privileges c
       WHERE c.grantee = current_user AND c.table_schema = 'public'
         AND NOT EXISTS (SELECT 1 FROM information_schema.table_privileges t WHERE t.grantee = c.grantee AND t.table_schema = 'public'
                          AND t.table_name = c.table_name AND t.privilege_type = c.privilege_type);
      want := 'investment_accounts.SELECT(id),investment_accounts.SELECT(ownerJointAccountId),investment_accounts.SELECT(ownerKind),investment_accounts.SELECT(ownerUserId),investment_accounts.SELECT(status),'
           || 'investor_deactivations.SELECT(userId),joint_account_members.SELECT(jointAccountId),joint_account_members.SELECT(userId),'
           || 'notification_deliveries.UPDATE(acceptedAt),notification_deliveries.UPDATE(attemptCount),notification_deliveries.UPDATE(cancelledAt),notification_deliveries.UPDATE(emailMessageId),'
           || 'notification_deliveries.UPDATE(failedAt),notification_deliveries.UPDATE(lastErrorCode),notification_deliveries.UPDATE(leaseExpiresAt),notification_deliveries.UPDATE(leaseToken),'
           || 'notification_deliveries.UPDATE(nextAttemptAt),notification_deliveries.UPDATE(status),notification_deliveries.UPDATE(suppressionReason),notification_deliveries.UPDATE(updatedAt),'
           || 'notification_delivery_attempts.UPDATE(errorCode),notification_delivery_attempts.UPDATE(finishedAt),notification_delivery_attempts.UPDATE(outcome),'
           || 'notification_requests.UPDATE(fanoutCompletedAt),notification_requests.UPDATE(fanoutCursor),notification_requests.UPDATE(fanoutHeldAt),notification_requests.UPDATE(fanoutHoldReason),'
           || 'notification_requests.UPDATE(fanoutRecipientLimit),notification_requests.UPDATE(fanoutStartedAt),notification_requests.UPDATE(recipientCount),notification_requests.UPDATE(status),'
           || 'notification_requests.UPDATE(updatedAt),staff_accounts.SELECT(id),staff_accounts.SELECT(status),'
           || 'users.SELECT(email),users.SELECT(emailVerifiedAt),users.SELECT(id),users.SELECT(role)';
      IF got IS DISTINCT FROM want THEN bad := bad || format('K02 column grants: %s', got); RAISE NOTICE 'FAIL K02: column grants differ: %', got;
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K02: exact column grant set'; END IF;
      -- Role attributes and memberships (both directions), ownership, custody schema, CREATE on public, sequences.
      SELECT string_agg(a, ',') INTO x FROM pg_roles r, LATERAL (VALUES (CASE WHEN r.rolsuper THEN 'SUPERUSER' END), (CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END),
          (CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END), (CASE WHEN r.rolcreatedb THEN 'CREATEDB' END), (CASE WHEN r.rolreplication THEN 'REPLICATION' END),
          (CASE WHEN r.rolinherit THEN 'INHERIT' END)) v(a) WHERE r.rolname = current_user AND a IS NOT NULL;
      IF x IS NOT NULL THEN bad := bad || format('K03 attributes: %s', x); RAISE NOTICE 'FAIL K03: role attributes %', x; ELSE ok := ok + 1; RAISE NOTICE 'PASS K03: no role attributes (NOINHERIT)'; END IF;
      -- Match the provisioning check: only the bootstrap-granted admin-only database owner is expected.
      IF EXISTS (SELECT 1 FROM pg_auth_members m
                  WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                     OR (m.roleid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                         AND NOT (m.member = (SELECT datdba FROM pg_database WHERE datname = current_database())
                                  AND m.grantor = 10::oid AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))) THEN
        bad := array_append(bad, 'K04 memberships'); RAISE NOTICE 'FAIL K04: unexpected role memberships exist';
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K04: no outbound or unexpected incoming memberships'; END IF;
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
                  WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND s.nspname !~ '^pg_(toast_)?temp_')  -- this script's own temp table
         OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) THEN
        bad := array_append(bad, 'K05 owns objects'); RAISE NOTICE 'FAIL K05: owns relations or functions';
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K05: owns no relations or functions'; END IF;
      IF has_schema_privilege(current_user, 'admin_authz', 'USAGE') OR has_schema_privilege(current_user, 'admin_authz', 'CREATE') OR has_schema_privilege(current_user, 'public', 'CREATE') THEN
        bad := array_append(bad, 'K06 schema privileges'); RAISE NOTICE 'FAIL K06: custody schema access or CREATE on public';
      ELSE ok := ok + 1; RAISE NOTICE 'PASS K06: no custody schema access, no CREATE on public'; END IF;
      SELECT string_agg(c.relname, ',') INTO x FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
       WHERE c.relkind = 'S' AND s.nspname = 'public' AND (has_sequence_privilege(current_user, c.oid, 'USAGE') OR has_sequence_privilege(current_user, c.oid, 'UPDATE'));
      IF x IS NOT NULL THEN bad := bad || format('K07 sequences: %s', x); RAISE NOTICE 'FAIL K07: sequence privileges on %', x; ELSE ok := ok + 1; RAISE NOTICE 'PASS K07: no sequence privileges'; END IF;
      -- Executable SECURITY DEFINER functions that are not trigger functions (a trigger function cannot be called directly).
      SELECT string_agg(s.nspname || '.' || p.proname, ',') INTO x FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE p.prosecdef AND p.prorettype <> 'trigger'::regtype AND s.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_schema_privilege(current_user, s.oid, 'USAGE') AND has_function_privilege(current_user, p.oid, 'EXECUTE');
      IF x IS NOT NULL THEN bad := bad || format('K08 secdef: %s', x); RAISE NOTICE 'FAIL K08: executable SECURITY DEFINER functions %', x; ELSE ok := ok + 1; RAISE NOTICE 'PASS K08: no executable SECURITY DEFINER function'; END IF;
    END;
  END IF;

  IF ok = 0 THEN RAISE EXCEPTION 'no checks ran for -v as=%', current_setting('starfetch.as'); END IF;
  IF array_length(bad, 1) IS NOT NULL THEN RAISE EXCEPTION 'A7_NEGATIVE_FAILED (%):%', array_length(bad, 1), E'\n  - ' || array_to_string(bad, E'\n  - '); END IF;
  RAISE NOTICE 'A7_NEGATIVE_OK: % refusals / catalog checks verified, % skipped for %', ok, skipped, current_user;
END
$$;
ROLLBACK;
