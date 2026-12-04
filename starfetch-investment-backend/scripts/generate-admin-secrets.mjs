#!/usr/bin/env node
/* global process, console */
// Generates a fresh, independent set of Phase A1 admin secrets (one per
// purpose) into a 0600 file OUTSIDE the repository. Secrets are never printed.
// Usage: node scripts/generate-admin-secrets.mjs [keyVersion]
// Copy each line into the deployment's secret store, then delete the file.
// Never reuse investor JWT/CSRF, TIN/bank, KYC or corporate keys.
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const version = process.argv[2] ?? 'v1';
if (!/^[A-Za-z0-9._-]{1,32}$/.test(version)) {
  console.error('Version must be 1-32 characters: letters, digits, dot, underscore, or hyphen.');
  process.exit(2);
}

const b64url = () => randomBytes(32).toString('base64url');
const lines = [
  `ADMIN_BFF_HMAC_KEYS_JSON=${JSON.stringify({ [`bff-${version}`]: b64url() })}`,
  `ADMIN_MFA_ENCRYPTION_KEYS_JSON=${JSON.stringify({ current: `mfa-${version}`, keys: { [`mfa-${version}`]: b64url() } })}`,
  `ADMIN_RECOVERY_CODE_HMAC_SECRET=${b64url()}`,
  `ADMIN_CSRF_HMAC_SECRET=${b64url()}`,
  `ADMIN_RATE_LIMIT_HMAC_SECRET=${b64url()}`,
  // A2-FAS: verifier evidence key. Install the SAME id + value in admin_authz.evidence_keys with
  // docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql (key-custody operator only; never the runtime DB role).
  `ADMIN_AUTHZ_EVIDENCE_KEY_ID=authz-${version}`,
  `ADMIN_AUTHZ_EVIDENCE_KEY=${b64url()}`,
  '# Not generated here: ADMIN_RATE_LIMIT_REDIS_REST_URL / _TOKEN (shared Upstash database, admin namespace',
  '# sf:admin:v1:rl:; a dedicated ACL-user token is RECOMMENDED - the backend does not check it, see ADMIN_A2_PRODUCTION_CONFIG.md),',
  '# ADMIN_STAFF_EMAIL_POLICY=any-domain-invitation-only, ADMIN_API_ENABLED, ADMIN_API_RELEASE_APPROVED.',
  '# The BFF needs the SAME ADMIN_BFF_HMAC_KEYS_JSON key id + value (E-02).',
];

const directory = join(homedir(), '.local', 'share', 'starfetch-admin-secrets');
await mkdir(directory, { recursive: true, mode: 0o700 });
await chmod(directory, 0o700);
const path = join(directory, `admin-secrets-${version}-${Date.now()}-${randomBytes(4).toString('hex')}.env`);
const handle = await open(path, 'wx', 0o600);
try {
  await handle.writeFile(`${lines.join('\n')}\n`, { encoding: 'utf8' });
  await handle.sync();
} finally {
  await handle.close();
}
await chmod(path, 0o600);
console.log(`Created independent admin secrets (version ${version}).`);
console.log(`Secret file (0600): ${path}`);
