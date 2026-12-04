#!/usr/bin/env node
// A2-FAS independent monitoring job for the authorization evidence boundary.
//
// Runs OUTSIDE the backend, with the AUDITOR database credential only (it can execute exactly three read-only
// functions: admin_authz.ledger_entries, reconcile, verify_ledger; it cannot write anything). Every run:
//   1. exports the new ledger entries (metadata only: no claims, no token hashes, no key material) to the independent
//      audit destination — a local/mounted directory, or an S3 bucket with Object Lock (COMPLIANCE retention) that the
//      backend's AWS role cannot write to. The destination itself is the export state (highest exported seq), so no
//      runtime-writable bookkeeping is trusted;
//   2. runs reconcile(): every protected row's evidence must be a ledger entry for that row (or the row must be a
//      pre-boundary legacy row / a state that never needs evidence);
//   3. re-verifies the MAC and entry hash of the newly exported range (or the whole ledger with --full).
// Exit codes: 0 = clean, 2 = FINDINGS (raise a P1 alert, see ADMIN_A2_AUTHZ_INCIDENT_RUNBOOK.md), 1 = the check could
// not run (fail closed: treat as an alert after 2 consecutive failures).
//
// Usage:
//   ADMIN_AUDITOR_DATABASE_URL=postgresql://starfetch_admin_auditor:…@…/neondb?sslmode=require \
//   node scripts/admin-authz-monitor.mjs --dir /mnt/audit/admin-authz            # directory destination
//   node scripts/admin-authz-monitor.mjs --s3-bucket <bucket> --s3-prefix admin-authz/ --retain-days 400
//   add --full for a complete verify_ledger pass (daily).
// Output: one JSON summary line on stdout (no secrets). Never prints the database URL.
/* global process, URL */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';

export const BATCH_RE = /^ledger-(\d{12})-(\d{12})\.ndjson$/;
export const batchName = (from, to) => `ledger-${String(from).padStart(12, '0')}-${String(to).padStart(12, '0')}.ndjson`;
export function highestExported(names) {
  let max = 0;
  for (const n of names) {
    const m = BATCH_RE.exec(n.split('/').pop() ?? '');
    if (m && Number(m[2]) > max) max = Number(m[2]);
  }
  return max;
}
export function toNdjson(rows) {
  return rows
    .map((r) => JSON.stringify({ seq: String(r.seq), recordedAt: new Date(r.recordedAt).toISOString(), tableName: r.tableName, operation: r.operation, rowId: r.rowId, dbUser: r.dbUser, kid: r.kid, mac: r.mac, entryHash: r.entryHash }))
    .join('\n') + '\n';
}

function parseArgs(argv) {
  const a = { dir: null, bucket: null, prefix: '', retainDays: 400, full: false, limit: 10000 };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--dir') a.dir = argv[++i];
    else if (k === '--s3-bucket') a.bucket = argv[++i];
    else if (k === '--s3-prefix') a.prefix = argv[++i] ?? '';
    else if (k === '--retain-days') a.retainDays = Number(argv[++i]);
    else if (k === '--full') a.full = true;
    else if (k === '--limit') a.limit = Number(argv[++i]);
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.dir === !a.bucket) throw new Error('exactly one of --dir or --s3-bucket is required');
  if (!Number.isInteger(a.retainDays) || a.retainDays < 1) throw new Error('--retain-days must be a positive integer');
  if (!Number.isInteger(a.limit) || a.limit < 1 || a.limit > 10000) throw new Error('--limit must be 1..10000');
  return a;
}

function dirDestination(dir) {
  mkdirSync(dir, { recursive: true });
  return {
    describe: 'directory',
    async names() {
      return readdirSync(dir);
    },
    async put(name, body) {
      const p = join(dir, name);
      if (existsSync(p)) throw new Error(`refusing to overwrite ${name}`);
      writeFileSync(p, body, { flag: 'wx', mode: 0o440 });
    },
  };
}

async function s3Destination(bucket, prefix, retainDays) {
  const { S3Client, ListObjectsV2Command, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({});
  return {
    describe: 's3-object-lock',
    async names() {
      const out = [];
      let token;
      do {
        const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
        for (const o of r.Contents ?? []) out.push(o.Key);
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      return out;
    },
    async put(name, body) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${prefix}${name}`,
          Body: body,
          ContentType: 'application/x-ndjson',
          ChecksumAlgorithm: 'SHA256',
          IfNoneMatch: '*',
          ObjectLockMode: 'COMPLIANCE',
          ObjectLockRetainUntilDate: new Date(Date.now() + retainDays * 86400e3),
        }),
      );
    },
  };
}

export async function run(argv, env = process.env) {
  const args = parseArgs(argv);
  const url = env.ADMIN_AUDITOR_DATABASE_URL;
  if (!url) throw new Error('ADMIN_AUDITOR_DATABASE_URL is required');
  const dest = args.dir ? dirDestination(args.dir) : await s3Destination(args.bucket, args.prefix, args.retainDays);
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    // Fail closed unless the credential is read-only on the protected tables: a superuser, the owner, the runtime or
    // the CLI credential would make the check self-attested by a party that can write what it checks.
    const who = await db.$queryRawUnsafe(`SELECT current_user::text AS u,
        (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s,
        bool_or(has_table_privilege(current_user, format('public.%I', t), 'INSERT,UPDATE,DELETE')) AS w
      FROM unnest(ARRAY['staff_sessions','staff_step_up_grants','admin_approval_requests','staff_role_assignments',
                        'staff_role_approvals','staff_accounts','staff_mfa_factors','staff_password_resets',
                        'staff_auth_challenges']) AS t`);
    if (who[0].s) throw new Error('refusing to run as a superuser: use the auditor credential');
    if (who[0].w) throw new Error('refusing to run with a credential that can write the protected tables: use the auditor credential');
    let after = highestExported(await dest.names());
    const firstNew = after + 1;
    let exported = 0;
    const batches = [];
    for (;;) {
      const rows = await db.$queryRawUnsafe('SELECT * FROM "admin_authz"."ledger_entries"($1::bigint, $2::int)', after, args.limit);
      if (rows.length === 0) break;
      const body = toNdjson(rows);
      const from = Number(rows[0].seq);
      const to = Number(rows[rows.length - 1].seq);
      const name = batchName(from, to);
      await dest.put(name, body);
      batches.push({ name, sha256: createHash('sha256').update(body).digest('hex'), entries: rows.length });
      exported += rows.length;
      after = to;
      if (rows.length < args.limit) break;
    }
    const findings = await db.$queryRawUnsafe('SELECT * FROM "admin_authz"."reconcile"()');
    const [vFrom, vTo] = args.full ? [0, after] : [firstNew, after];
    const ledgerProblems = vTo >= vFrom ? await db.$queryRawUnsafe('SELECT * FROM "admin_authz"."verify_ledger"($1::bigint, $2::bigint)', vFrom, vTo) : [];
    const summary = {
      check: 'admin-authz-monitor',
      at: new Date().toISOString(),
      dbUser: who[0].u,
      destination: dest.describe,
      exported,
      batches,
      exportedThrough: after,
      verifiedRange: vTo >= vFrom ? [vFrom, vTo] : null,
      reconcileFindings: findings.map((f) => ({ tableName: f.tableName, rowId: f.rowId, finding: f.finding })),
      ledgerProblems: ledgerProblems.map((p) => ({ seq: String(p.seq), tableName: p.tableName, rowId: p.rowId, problem: p.problem })),
    };
    summary.status = summary.reconcileFindings.length || summary.ledgerProblems.length ? 'FINDINGS' : 'CLEAN';
    return summary;
  } finally {
    await db.$disconnect();
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`).href;
if (invokedDirectly) {
  run(process.argv.slice(2))
    .then((s) => {
      process.stdout.write(`${JSON.stringify(s)}\n`);
      process.exit(s.status === 'CLEAN' ? 0 : 2);
    })
    .catch((e) => {
      process.stdout.write(`${JSON.stringify({ check: 'admin-authz-monitor', status: 'ERROR', error: String(e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, '<url>') })}\n`);
      process.exit(1);
    });
}
