#!/usr/bin/env node
// A2-FAS independent monitoring job for the authorization evidence boundary.
//
// Runs OUTSIDE the backend, with the AUDITOR database credential only (it can execute exactly three read-only
// functions: admin_authz.ledger_entries, reconcile, verify_ledger; it cannot write anything). Every run, inside ONE
// read-only REPEATABLE READ snapshot:
//   1. reads and verifies EVERY previously exported batch object (header, record hash, hash chain, numbering) from the
//      independent destination — a local/mounted directory, or an S3 bucket with Object Lock (COMPLIANCE retention)
//      that the backend's AWS role cannot write to;
//   2. reads the FULL ledger and compares every exported record field by field with the database's current entry:
//      an exported entry that was deleted or rewritten is a finding even when the rewrite is internally consistent
//      (verify_ledger and reconcile cannot see that — the exported copy is the independent reference);
//   3. exports every ledger entry visible in the snapshot that has never been exported, in a new immutable batch.
//      Completeness is a set comparison, not a sequence high-water mark, so an entry whose transaction commits after
//      a higher sequence number was exported (late commit) is exported by the next run, never skipped;
//   4. runs reconcile() (every protected row ↔ its ledger entry) and verify_ledger() (MAC + entry hash).
// What it cannot do: a compromised backend holds the evidence key, so evidence it mints for a write that passes every
// guard is VALID — reconciliation reports it as clean. The export only attributes it (row, writing role, time) for
// human review; it is not flagged as malicious automatically.
//
// Exit codes: 0 = clean, 2 = FINDINGS (P1 alert, see ADMIN_A2_AUTHZ_INCIDENT_RUNBOOK.md), 1 = the check could not run
// (fail closed: treat as an alert after 2 consecutive failures).
//
// Usage:
//   ADMIN_AUDITOR_DATABASE_URL=postgresql://starfetch_admin_auditor:…@…/neondb?sslmode=require \
//   node scripts/admin-authz-monitor.mjs --dir /mnt/audit/admin-authz            # directory destination
//   node scripts/admin-authz-monitor.mjs --s3-bucket <bucket> --s3-prefix admin-authz/ --retain-days 400
//   --full               verify_ledger over the whole ledger (default: the entries exported by this run)
//   --late-window-seconds N   late-commit tolerance (default 900; see LATE_ENTRY_OUTSIDE_WINDOW)
//   --limit N            ledger read page size, 1..10000 (default 10000)
//   --expect-head B:SHA  the previous run's exportHead (stored by the scheduler OUTSIDE the destination): detects removal
//                        of the newest batches or of the whole destination, which the hash chain alone cannot show
//   --a7-max-backlog-age-seconds N   A7 outbox: oldest due e-mail older than N seconds is a finding (default 900)
//   --a7-max-failed-24h N            A7 outbox: more than N FAILED deliveries in 24 h is a finding (default 10)
//   A7 (when installed): admin_authz.a7_monitor_stats() — counts and ages only — read in the same read-only snapshot;
//   backlog age, FAILED / UNCERTAIN, expired leases, held / stalled fan-outs, overdue schedules (scheduler health) and
//   outbox evidence reconciliation. Present but not executable by this credential = the run fails (fail closed).
// Output: one JSON summary line on stdout (no secrets). Never prints the database URL.
/* global process, URL */
import { randomBytes } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { A7_DEFAULT_THRESHOLDS, BATCH_RE, batchName, buildBatch, canonical, checkExport, checkHead, compareWithDb, evaluateA7, headOf, parseHead } from './admin-authz-monitor-lib.mjs';

const LEGACY_BATCH_RE = /^ledger-\d{12}-\d{12}\.ndjson$/;
const PROTECTED = ['staff_sessions', 'staff_step_up_grants', 'admin_approval_requests', 'staff_role_assignments', 'staff_role_approvals',
  'staff_accounts', 'staff_mfa_factors', 'staff_password_resets', 'staff_auth_challenges'];

function parseArgs(argv) {
  const a = { dir: null, bucket: null, prefix: '', retainDays: 400, full: false, lateWindowSeconds: 900, limit: 10000, expectHead: null,
    a7MaxBacklogAgeSeconds: A7_DEFAULT_THRESHOLDS.maxBacklogAgeSeconds, a7MaxFailed24h: A7_DEFAULT_THRESHOLDS.maxFailed24h };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--dir') a.dir = argv[++i];
    else if (k === '--s3-bucket') a.bucket = argv[++i];
    else if (k === '--s3-prefix') a.prefix = argv[++i] ?? '';
    else if (k === '--retain-days') a.retainDays = Number(argv[++i]);
    else if (k === '--full') a.full = true;
    else if (k === '--late-window-seconds') a.lateWindowSeconds = Number(argv[++i]);
    else if (k === '--limit') a.limit = Number(argv[++i]);
    else if (k === '--expect-head') a.expectHead = parseHead(argv[++i]);
    else if (k === '--a7-max-backlog-age-seconds') a.a7MaxBacklogAgeSeconds = Number(argv[++i]);
    else if (k === '--a7-max-failed-24h') a.a7MaxFailed24h = Number(argv[++i]);
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.dir === !a.bucket) throw new Error('exactly one of --dir or --s3-bucket is required');
  if (!Number.isInteger(a.retainDays) || a.retainDays < 1) throw new Error('--retain-days must be a positive integer');
  if (!Number.isInteger(a.lateWindowSeconds) || a.lateWindowSeconds < 60) throw new Error('--late-window-seconds must be an integer >= 60');
  if (!Number.isInteger(a.limit) || a.limit < 1 || a.limit > 10000) throw new Error('--limit must be 1..10000');
  if (!Number.isInteger(a.a7MaxBacklogAgeSeconds) || a.a7MaxBacklogAgeSeconds < 60) throw new Error('--a7-max-backlog-age-seconds must be an integer >= 60');
  if (!Number.isInteger(a.a7MaxFailed24h) || a.a7MaxFailed24h < 0) throw new Error('--a7-max-failed-24h must be a non-negative integer');
  return a;
}

/** Directory destination: write-once objects (atomic create via hard link, never overwrite), read-only mode. */
function dirDestination(dir) {
  mkdirSync(dir, { recursive: true });
  return {
    describe: 'directory',
    async names() {
      return readdirSync(dir);
    },
    async get(name) {
      return readFileSync(join(dir, name), 'utf8');
    },
    async put(name, body) {
      const final = join(dir, name);
      const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`);
      writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 });
      try {
        linkSync(tmp, final); // fails with EEXIST: an existing object is never replaced
      } catch (e) {
        if (!['ENOTSUP', 'EPERM', 'EXDEV', 'ENOSYS'].includes(e.code)) {
          unlinkSync(tmp);
          throw e;
        }
        writeFileSync(final, body, { flag: 'wx' }); // file systems without hard links: still never overwrites
      }
      unlinkSync(tmp);
      chmodSync(final, 0o440);
    },
  };
}

async function s3Destination(bucket, prefix, retainDays) {
  const { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({});
  return {
    describe: 's3-object-lock',
    async names() {
      const out = [];
      let token;
      do {
        const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
        for (const o of r.Contents ?? []) {
          out.push(o.Key.slice(prefix.length));
        }
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      return out;
    },
    async get(name) {
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `${prefix}${name}` }));
      return r.Body.transformToString('utf-8');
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

  // 1. The exported objects (independent reference) — read before touching the database.
  const names = await dest.names();
  if (names.some((n) => LEGACY_BATCH_RE.test(n))) {
    // Pre-correction exports (FAS format: no header, no chain) cannot be verified: fail closed, never ignore them.
    throw new Error('destination holds pre-correction ledger-*.ndjson exports: point the job at a new --dir / --s3-prefix (the first run re-exports the full ledger)');
  }
  const files = new Map();
  for (const n of names.filter((x) => BATCH_RE.test(x))) files.set(n, await dest.get(n));
  const exp = checkExport(files);
  const headFindings = checkHead(files, args.expectHead);

  const db = new PrismaClient({ datasourceUrl: url });
  try {
    const snap = await db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        // Fail closed unless the credential is read-only on the protected tables: a superuser, the owner, the runtime
        // or the CLI credential would make the check self-attested by a party that can write what it checks.
        const who = await tx.$queryRawUnsafe(
          `SELECT current_user::text AS u, clock_timestamp() AS at,
                  (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s,
                  bool_or(has_table_privilege(current_user, format('public.%I', t), 'INSERT,UPDATE,DELETE')) AS w
             FROM unnest($1::text[]) AS t`,
          PROTECTED,
        );
        if (who[0].s) throw new Error('refusing to run as a superuser: use the auditor credential');
        if (who[0].w) throw new Error('refusing to run with a credential that can write the protected tables: use the auditor credential');
        // 2. The full ledger visible in this snapshot.
        const ledger = new Map();
        for (let after = 0n; ; ) {
          const rows = await tx.$queryRawUnsafe('SELECT * FROM "admin_authz"."ledger_entries"($1::bigint, $2::int)', after, args.limit);
          for (const r of rows) ledger.set(String(r.seq), canonical(r));
          if (rows.length < args.limit) break;
          after = BigInt(rows[rows.length - 1].seq);
        }
        const findings = await tx.$queryRawUnsafe('SELECT * FROM "admin_authz"."reconcile"()');
        // A7 outbox aggregates (same snapshot). Not installed (before m29 + ADMIN_A7_AUTHZ_GUARDS.sql) is reported as such.
        const [a7fn] = await tx.$queryRawUnsafe(`SELECT to_regprocedure('"admin_authz"."a7_monitor_stats"()') IS NOT NULL AS present`);
        const a7row = a7fn?.present ? (await tx.$queryRawUnsafe('SELECT * FROM "admin_authz"."a7_monitor_stats"()'))[0] : null;
        return { who: who[0], ledger, findings, a7row, a7present: Boolean(a7fn?.present) };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 300_000, maxWait: 30_000 },
    );

    // 3. Historical comparison + completeness.
    const cmp = compareWithDb(exp.records, snap.ledger, { lastSnapshotAt: exp.last.snapshotAt, lateWindowMs: args.lateWindowSeconds * 1000 });
    let batchWritten = null;
    let exportHead = exp.last.text === null ? null : headOf(batchName(exp.last.batch), exp.last.text);
    if (cmp.toExport.length > 0) {
      const batch = exp.last.batch + 1;
      const name = batchName(batch);
      const text = buildBatch({ batch, prevText: exp.last.text, snapshotAt: snap.who.at, records: cmp.toExport });
      await dest.put(name, text);
      exportHead = headOf(name, text);
      batchWritten = { name, entries: cmp.toExport.length, minSeq: cmp.toExport[0].seq, maxSeq: cmp.toExport[cmp.toExport.length - 1].seq };
    }

    // 4. Ledger self-consistency for the newly exported entries (or the whole ledger).
    const seqs = args.full ? [...snap.ledger.keys()] : cmp.toExport.map((r) => r.seq);
    let ledgerProblems = [];
    if (seqs.length) {
      const lo = seqs.reduce((a, b) => (BigInt(b) < BigInt(a) ? b : a));
      const hi = seqs.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a));
      ledgerProblems = await db.$queryRawUnsafe('SELECT * FROM "admin_authz"."verify_ledger"($1::bigint, $2::bigint)', BigInt(lo), BigInt(hi));
    }

    const allExported = [...exp.records.keys(), ...cmp.toExport.map((r) => r.seq)];
    const summary = {
      check: 'admin-authz-monitor',
      at: new Date(snap.who.at).toISOString(),
      dbUser: snap.who.u,
      destination: dest.describe,
      ledgerEntries: snap.ledger.size,
      exported: cmp.toExport.length,
      lateEntries: cmp.late,
      batch: batchWritten,
      exportedBatches: exp.last.batch + (batchWritten ? 1 : 0),
      exportedEntries: allExported.length,
      exportedThrough: allExported.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a), '0'),
      exportHead,
      exportFindings: [...headFindings, ...exp.findings, ...cmp.findings],
      reconcileFindings: snap.findings.map((f) => ({ tableName: f.tableName, rowId: f.rowId, finding: f.finding })),
      ledgerProblems: ledgerProblems.map((p) => ({ seq: String(p.seq), tableName: p.tableName, rowId: p.rowId, problem: p.problem })),
      a7: snap.a7present
        ? { installed: true, ...evaluateA7(snap.a7row, { maxBacklogAgeSeconds: args.a7MaxBacklogAgeSeconds, maxFailed24h: args.a7MaxFailed24h }) }
        : { installed: false, stats: null, findings: [] },
    };
    summary.status =
      summary.exportFindings.length || summary.reconcileFindings.length || summary.ledgerProblems.length || summary.a7.findings.length ? 'FINDINGS' : 'CLEAN';
    return summary;
  } finally {
    await db.$disconnect();
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`).href;
// Exit only after the summary has been flushed: process.exit() right after a large write to a pipe can truncate it
// (found with an incident-sized summary of ~290 KB; the scheduler must always receive one complete JSON line).
const emit = (obj, code) => process.stdout.write(`${JSON.stringify(obj)}\n`, () => process.exit(code));
if (invokedDirectly) {
  run(process.argv.slice(2))
    .then((s) => emit(s, s.status === 'CLEAN' ? 0 : 2))
    .catch((e) => emit({ check: 'admin-authz-monitor', status: 'ERROR', error: String(e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, '<url>') }, 1));
}
