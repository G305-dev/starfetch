-- A2-FAS — install (or rotate) the authorization-evidence key in the key-custody schema.
--
-- WHO: the key-custody operator, connected with the OWNER credential from an operator workstation (never from a
-- runtime). The statement runs as the NOLOGIN custody role via SET LOCAL ROLE; the owner does not inherit its rights.
-- WHAT: the SAME key id and key that are configured as ADMIN_AUTHZ_EVIDENCE_KEY_ID / ADMIN_AUTHZ_EVIDENCE_KEY in the
-- backend (and in the operator CLI environment). The key is base64url (as produced by scripts/generate-admin-secrets.mjs).
--
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-2026-12 \
--        -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql
--   (psql then prompts for the key so it never appears in shell history or the process list.)
--
-- ROTATION (no downtime): 1) install the NEW kid with this script (status ACTIVE); 2) deploy the backend/CLI with the
-- new ADMIN_AUTHZ_EVIDENCE_KEY_ID/KEY; 3) after the deployment is complete, retire the old kid:
--   psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=<old> -v retire=1 -f ...KEY_INSTALL.sql
-- A RETIRED key no longer authorizes new writes but stays in the table so verify_ledger can re-check old entries.
-- Keys are never deleted (trigger). If a key is suspected compromised: retire it immediately (step 3 first), then
-- follow ADMIN_A2_AUTHZ_INCIDENT_RUNBOOK.md.
\set ON_ERROR_STOP on
\if :{?kid}
\else
  \echo 'pass -v kid=<key id>'
  \quit
\endif
SELECT set_config('starfetch.authz_role', :'authz_role', false), set_config('starfetch.kid', :'kid', false) \gset sf_discard_
\if :{?retire}
BEGIN;
SELECT format('SET LOCAL ROLE %I', current_setting('starfetch.authz_role')) AS sql \gset
:sql;
UPDATE "admin_authz"."evidence_keys" SET "status" = 'RETIRED', "retiredAt" = clock_timestamp()
 WHERE "kid" = current_setting('starfetch.kid') AND "status" <> 'RETIRED';
SELECT "kid", "status", "createdAt", "retiredAt" FROM "admin_authz"."evidence_keys" ORDER BY "createdAt";
COMMIT;
\else
\if :{?key_b64url}
\else
  \prompt 'Authorization evidence key (base64url, same value as ADMIN_AUTHZ_EVIDENCE_KEY): ' key_b64url
\endif
SELECT set_config('starfetch.key', :'key_b64url', false) \gset sf_discard_
BEGIN;
SELECT format('SET LOCAL ROLE %I', current_setting('starfetch.authz_role')) AS sql \gset
:sql;
DO $$
DECLARE
  k text := current_setting('starfetch.key');
  raw bytea;
BEGIN
  IF k !~ '^[A-Za-z0-9_-]{43,}$' THEN RAISE EXCEPTION 'AUTHZ_KEY_REFUSED: the key must be base64url of at least 32 bytes'; END IF;
  raw := decode(translate(k, '-_', '+/') || repeat('=', (4 - length(k) % 4) % 4), 'base64');
  IF length(raw) < 32 THEN RAISE EXCEPTION 'AUTHZ_KEY_REFUSED: the key decodes to fewer than 32 bytes'; END IF;
  IF EXISTS (SELECT 1 FROM "admin_authz"."evidence_keys" WHERE "kid" = current_setting('starfetch.kid')) THEN
    RAISE EXCEPTION 'AUTHZ_KEY_REFUSED: key id % already exists (key ids are never reused)', current_setting('starfetch.kid');
  END IF;
  INSERT INTO "admin_authz"."evidence_keys" ("kid", "secret", "status") VALUES (current_setting('starfetch.kid'), raw, 'ACTIVE');
END
$$;
SELECT set_config('starfetch.key', '', false) \gset sf_discard_
SELECT "kid", "status", "createdAt", "retiredAt" FROM "admin_authz"."evidence_keys" ORDER BY "createdAt";
COMMIT;
\endif
