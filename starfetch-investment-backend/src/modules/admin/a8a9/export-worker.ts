import { createHash, randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { redactAuditDetails } from '../audit/admin-audit.service';
import { parseA8A9Config } from './a8a9-config';
import { A8A9_AUDIT, A8A9_FLAGS, A8A9_LIMITS, AUDIT_EXPORT_COLUMNS, REPORT_CATALOGUE, ReportKey } from './a8a9.constants';
import { csvLine } from './a8a9-common';

/**
 * Phase A8 — the bounded export worker (`admin-cli exports-run --once`). There is NO HTTP endpoint and NO scheduler: an
 * operator (or a restricted CI job) runs one bounded pass. It connects ONLY with EXPORT_WORKER_DATABASE_URL as the
 * dedicated role `starfetch_export_worker` (never DATABASE_URL) and refuses to run when:
 *   - ADMIN_EXPORT_WORKER_ENABLED is not approved-v1 (nothing is connected or read);
 *   - the connected role is not exactly the worker role, or holds any write it must not have.
 * One pass: expire due jobs and purge their files → claim up to N jobs (QUEUED, or RUNNING with an expired lease) →
 * produce each CSV from allow-listed columns (formula-escaped, ≤ 50 000 rows, ≤ 5 MiB) → store the artifact and mark
 * READY (or FAILED / re-QUEUED) with a SYSTEM audit event. The database re-checks every transition and the digest.
 */
export class ExportWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ExportRunOptions {
  maxJobs?: number;
  /** Tests move time; production uses the wall clock (the DB checks completedAt against its own clock ±30 s). */
  now?: () => Date;
}

export interface ExportRunSummary {
  workerRunId: string;
  expired: number;
  purged: number;
  claimed: number;
  ready: number;
  failed: number;
  requeued: number;
}

const FORBIDDEN_WRITES = [
  'ledger_journals',
  'ledger_entries',
  'ledger_reservations',
  'financial_transactions',
  'financial_settlements',
  'investments',
  'products',
  'investment_accounts',
  'staff_accounts',
  'staff_role_assignments',
  'staff_sessions',
  'admin_approval_requests',
  'admin_setting_versions',
  'document_access_grants',
  'support_tickets',
  'support_messages',
  'support_internal_notes',
  'support_ticket_events',
  'report_export_retrievals',
  'notification_events',
  'notification_deliveries',
  'bank_account_records',
] as const;

/** Verifies the connected role is exactly the dedicated, least-privileged export worker role. */
export async function assertExportWorkerRole(db: PrismaClient, expectedRole: string): Promise<void> {
  const [me] = await db.$queryRaw<Array<{ role: string; plain: boolean }>>`
    SELECT current_user::text AS role,
           (current_user = session_user AND r."rolcanlogin" AND NOT r."rolinherit"
            AND NOT r."rolsuper" AND NOT r."rolbypassrls" AND NOT r."rolcreaterole" AND NOT r."rolcreatedb" AND NOT r."rolreplication"
            AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m."member" = r."oid" OR
              (m."roleid" = r."oid" AND NOT (
                m."member" = (SELECT datdba FROM pg_database WHERE datname = current_database())
                AND m."grantor" = 10::oid AND m."admin_option" AND NOT m."inherit_option" AND NOT m."set_option")))
            AND NOT has_schema_privilege(current_user, 'admin_authz', 'USAGE')
            AND NOT has_schema_privilege(current_user, 'admin_authz', 'CREATE')) AS plain
      FROM pg_roles r WHERE r."rolname" = current_user`;
  if (!me || me.role !== expectedRole || !me.plain) throw new ExportWorkerError('WORKER_ROLE_REQUIRED', 'The export worker must connect as the dedicated export worker role.');
  const over = await db.$queryRaw<Array<{ t: string }>>`
    SELECT t FROM unnest(${[...FORBIDDEN_WRITES]}::text[]) AS t
     WHERE to_regclass(format('public.%I', t)) IS NOT NULL
       AND (has_table_privilege(format('public.%I', t), 'INSERT') OR has_table_privilege(format('public.%I', t), 'UPDATE')
            OR has_table_privilege(format('public.%I', t), 'DELETE') OR has_table_privilege(format('public.%I', t), 'TRUNCATE'))`;
  if (over.length > 0) throw new ExportWorkerError('WORKER_ROLE_OVERPRIVILEGED', `The export worker role holds write privileges it must not have (${over.length} relation(s)); refusing to run.`);
  const [x] = await db.$queryRaw<Array<{ n: number }>>`
    SELECT ((SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
              WHERE s.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                AND (has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE') OR has_table_privilege(c.oid, 'TRIGGER') OR has_table_privilege(c.oid, 'REFERENCES')))
          + (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
              WHERE s.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                AND c.relname NOT IN ('report_export_jobs', 'report_export_artifacts', 'admin_audit_events')
                AND (has_table_privilege(c.oid, 'INSERT') OR has_table_privilege(c.oid, 'UPDATE')
                     OR has_any_column_privilege(c.oid, 'INSERT') OR has_any_column_privilege(c.oid, 'UPDATE')))
          + (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
              WHERE s.nspname = 'public' AND c.relkind = 'S' AND (has_sequence_privilege(c.oid, 'USAGE') OR has_sequence_privilege(c.oid, 'UPDATE') OR has_sequence_privilege(c.oid, 'SELECT')))
          + (SELECT count(*) FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
              WHERE p.prosecdef AND p.prorettype <> 'trigger'::regtype AND s.nspname NOT IN ('pg_catalog', 'information_schema')
                AND has_schema_privilege(s.oid, 'USAGE') AND has_function_privilege(p.oid, 'EXECUTE'))
          + (CASE WHEN has_schema_privilege('public', 'CREATE') THEN 1 ELSE 0 END))::int AS n`;
  if (!x || x.n !== 0) throw new ExportWorkerError('WORKER_ROLE_OVERPRIVILEGED', `The export worker role holds destructive, sequence, schema or function privileges it must not have (${x?.n ?? '?'}); refusing to run.`);
}

type Job = { id: string; kind: string; reportKey: string | null; parameters: Prisma.JsonValue; attempts: number; status: string; retentionHours: number; version: number; requestedByStaffId: string };
type Db = PrismaClient | Prisma.TransactionClient;
type Rows = Array<Record<string, unknown>>;

export class ExportLimitError extends Error {
  constructor(readonly code: 'ROW_LIMIT_EXCEEDED' | 'SIZE_LIMIT_EXCEEDED') {
    super(code);
  }
}

const dayStart = (d: string) => new Date(`${d}T00:00:00.000Z`);

/** The allow-listed source query of each export (READ ONLY; `limit` = maxRows + 1 to detect overflow). */
export async function sourceRows(db: Db, job: Pick<Job, 'kind' | 'reportKey' | 'parameters'>, limit: number): Promise<{ columns: readonly string[]; rows: Rows }> {
  const p = (job.parameters ?? {}) as Record<string, string | undefined>;
  const from = p.from ? dayStart(p.from) : null;
  const to = p.to ? dayStart(p.to) : null;
  const between = (col: Prisma.Sql) => (from && to ? Prisma.sql`${col} >= ${from} AND ${col} < ${to}` : Prisma.sql`TRUE`);
  if (job.kind === 'AUDIT') {
    if (!from || !to) throw new Error('audit export without a window');
    const extra: Prisma.Sql[] = [];
    if (p.action) extra.push(Prisma.sql`e."action" = ${p.action}`);
    if (p.actorStaffId) extra.push(Prisma.sql`e."actorStaffId" = ${p.actorStaffId}::uuid`);
    const rows = await db.$queryRaw<Rows>`
      SELECT e."sequence"::text AS "sequence", e."occurredAt", e."actorKind", e."actorStaffId"::text AS "actorStaffId", e."action", e."targetType", e."targetId", e."outcome", e."reasonCode"
        FROM "admin_audit_events" e
       WHERE ${between(Prisma.sql`e."occurredAt"`)} ${extra.length ? Prisma.sql`AND ${Prisma.join(extra, ' AND ')}` : Prisma.empty}
       ORDER BY e."sequence" ASC LIMIT ${limit}`;
    return { columns: AUDIT_EXPORT_COLUMNS, rows };
  }
  const key = job.reportKey as ReportKey;
  const columns = REPORT_CATALOGUE[key].columns;
  let rows: Rows;
  switch (key) {
    case 'STAFF_DIRECTORY':
      rows = await db.$queryRaw<Rows>`
        SELECT s."id"::text AS "staffId", s."status"::text AS "status",
               COALESCE((SELECT array_agg(g."roleKey"::text ORDER BY g."roleKey") FROM "staff_role_assignments" g WHERE g."staffAccountId" = s."id" AND g."status"::text = 'ACTIVE'), '{}') AS "roles",
               EXISTS (SELECT 1 FROM "staff_mfa_factors" f WHERE f."staffAccountId" = s."id" AND f."status"::text = 'ACTIVE') AS "mfaActive",
               s."createdAt", s."lastLoginAt"
          FROM "staff_accounts" s WHERE ${between(Prisma.sql`s."createdAt"`)} ORDER BY s."createdAt" ASC, s."id" ASC LIMIT ${limit}`;
      break;
    case 'APPROVAL_REQUESTS':
      rows = await db.$queryRaw<Rows>`
        SELECT r."id"::text AS "approvalRequestId", r."action"::text AS "action", r."targetType", r."status"::text AS "status",
               r."makerStaffId"::text AS "makerStaffId", r."checkerStaffId"::text AS "checkerStaffId", r."createdAt", r."decidedAt"
          FROM "admin_approval_requests" r WHERE ${between(Prisma.sql`r."createdAt"`)} ORDER BY r."createdAt" ASC, r."id" ASC LIMIT ${limit}`;
      break;
    case 'INVESTMENT_ACCOUNT_REGISTER':
      rows = await db.$queryRaw<Rows>`
        SELECT a."accountReference", a."status"::text AS "status", a."ownerKind"::text AS "ownerKind", a."currency"::text AS "currency", a."activatedAt", a."closedAt"
          FROM "investment_accounts" a WHERE ${between(Prisma.sql`a."createdAt"`)} ORDER BY a."createdAt" ASC, a."accountReference" ASC LIMIT ${limit}`;
      break;
    case 'NOTIFICATION_DELIVERY_SUMMARY':
      rows = await db.$queryRaw<Rows>`
        SELECT to_char(d."queuedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "day", d."channel"::text AS "channel", d."status"::text AS "status", count(*)::int AS "count"
          FROM "notification_deliveries" d WHERE ${between(Prisma.sql`d."queuedAt"`)}
         GROUP BY 1, 2, 3 ORDER BY 1, 2, 3 LIMIT ${limit}`;
      break;
    default:
      throw new Error('unknown report');
  }
  return { columns, rows };
}

/** Header + rows as CSV (RFC 4180, CRLF, formula-escaped). Throws ExportLimitError past the row / byte limits. */
export function renderCsv(columns: readonly string[], rows: Rows, maxRows: number): { content: Buffer; rowCount: number; sha256: string } {
  if (rows.length > maxRows) throw new ExportLimitError('ROW_LIMIT_EXCEEDED');
  const parts: string[] = [csvLine(columns)];
  let bytes = Buffer.byteLength(parts[0]);
  for (const r of rows) {
    const line = csvLine(columns.map((c) => r[c]));
    bytes += Buffer.byteLength(line);
    if (bytes > A8A9_LIMITS.exportBytesMax) throw new ExportLimitError('SIZE_LIMIT_EXCEEDED');
    parts.push(line);
  }
  const content = Buffer.from(parts.join(''), 'utf8');
  return { content, rowCount: rows.length, sha256: createHash('sha256').update(content).digest('hex') };
}

const floorMs = (d: Date) => new Date(Math.floor(d.getTime()));

async function audit(tx: Prisma.TransactionClient, action: string, jobId: string, outcome: 'SUCCESS' | 'FAILED', details: Record<string, unknown>, reasonCode: string | null = null) {
  await tx.adminAuditEvent.create({
    data: {
      actorKind: 'SYSTEM',
      action,
      targetType: 'report_export_job',
      targetId: jobId,
      outcome,
      reasonCode,
      details: redactAuditDetails(details) as Prisma.InputJsonValue,
    },
  });
}

/** One bounded pass with an already-verified worker connection (exported for the integration tests). */
export async function runExportPass(db: PrismaClient, opts: { maxJobs: number; now: () => Date; workerRunId: string }): Promise<ExportRunSummary> {
  const s: ExportRunSummary = { workerRunId: opts.workerRunId, expired: 0, purged: 0, claimed: 0, ready: 0, failed: 0, requeued: 0 };
  // Transactions run at the database default (READ COMMITTED), which the audit chain trigger requires; admin code never
  // sets an isolation level (K-12).

  // 1. Expire (READY past expiresAt; QUEUED past its retention window) and purge files of EXPIRED / FAILED jobs.
  const now0 = floorMs(opts.now());
  const due = await db.$queryRaw<Array<{ id: string; status: string }>>`
    SELECT "id"::text AS id, "status" FROM "report_export_jobs"
     WHERE ("status" = 'READY' AND "expiresAt" <= ${now0}) OR ("status" = 'QUEUED' AND "createdAt" + make_interval(hours => "retentionHours") <= ${now0})
     ORDER BY "createdAt" LIMIT 200`;
  for (const d of due) {
    await db.$transaction(async (tx) => {
      const [j] = await tx.$queryRaw<Job[]>`SELECT "id"::text AS id, "status", "version", "attempts" FROM "report_export_jobs" WHERE "id" = ${d.id}::uuid FOR UPDATE`;
      if (!j || j.status !== d.status) return;
      const at = floorMs(opts.now());
      await tx.reportExportJob.update({
        where: { id: d.id },
        data: d.status === 'QUEUED' ? { status: 'EXPIRED', completedAt: at, expiresAt: at, version: j.version + 1 } : { status: 'EXPIRED', version: j.version + 1 },
      });
      s.expired += 1;
    });
  }
  const purgeable = await db.$queryRaw<Array<{ jobId: string }>>`
    SELECT a."jobId"::text AS "jobId" FROM "report_export_artifacts" a JOIN "report_export_jobs" j ON j."id" = a."jobId"
     WHERE a."content" IS NOT NULL AND j."status" IN ('EXPIRED', 'FAILED') LIMIT 200`;
  for (const p of purgeable) {
    await db.reportExportArtifact.update({ where: { jobId: p.jobId }, data: { content: null, purgedAt: floorMs(opts.now()) } });
    s.purged += 1;
  }

  // 2. Claim and produce, one job per transaction step (lease 300 s; SKIP LOCKED so two operators never collide).
  for (let i = 0; i < opts.maxJobs; i += 1) {
    const claimed = await db.$transaction(async (tx) => {
      const at = floorMs(opts.now());
      const [j] = await tx.$queryRaw<Job[]>`
        SELECT "id"::text AS id, "kind", "reportKey", "parameters", "attempts", "status", "retentionHours", "version", "requestedByStaffId"::text AS "requestedByStaffId"
          FROM "report_export_jobs"
         WHERE "status" = 'QUEUED' OR ("status" = 'RUNNING' AND "leaseUntil" < ${at})
         ORDER BY "createdAt" ASC LIMIT 1 FOR UPDATE SKIP LOCKED`;
      if (!j) return null;
      if (j.status === 'RUNNING' && j.attempts >= A8A9_LIMITS.exportAttemptsMax) {
        await tx.reportExportJob.update({ where: { id: j.id }, data: { status: 'FAILED', failureCode: 'ATTEMPTS_EXHAUSTED', leaseOwner: null, leaseUntil: null, completedAt: at, version: j.version + 1 } });
        await audit(tx, A8A9_AUDIT.EXPORT_JOB_FAILED, j.id, 'FAILED', { exportKind: j.kind, report: j.reportKey, failure: 'ATTEMPTS_EXHAUSTED', attempts: j.attempts }, 'ATTEMPTS_EXHAUSTED');
        s.failed += 1;
        return 'skip' as const;
      }
      await tx.reportExportJob.update({
        where: { id: j.id },
        data: { status: 'RUNNING', attempts: j.attempts + 1, leaseOwner: opts.workerRunId, leaseUntil: new Date(at.getTime() + A8A9_LIMITS.exportLeaseSeconds * 1000), startedAt: at, version: j.version + 1 },
      });
      return { ...j, attempts: j.attempts + 1, version: j.version + 1 };
    });
    if (claimed === null) break;
    if (claimed === 'skip') continue;
    s.claimed += 1;
    const job = claimed;
    const maxRows = Math.min(A8A9_LIMITS.exportRowsMax, job.kind === 'AUDIT' ? A8A9_LIMITS.exportRowsMax : REPORT_CATALOGUE[job.reportKey as ReportKey].maxRows);
    let produced: { content: Buffer; rowCount: number; sha256: string } | null = null;
    let failure: 'SOURCE_QUERY_FAILED' | 'ROW_LIMIT_EXCEEDED' | 'SIZE_LIMIT_EXCEEDED' | null = null;
    try {
      const src = await sourceRows(db, job, maxRows + 1);
      produced = renderCsv(src.columns, src.rows, maxRows);
    } catch (e) {
      failure = e instanceof ExportLimitError ? e.code : 'SOURCE_QUERY_FAILED';
    }
    await db.$transaction(async (tx) => {
      const [cur] = await tx.$queryRaw<Job[]>`SELECT "id"::text AS id, "status", "version", "attempts", "kind", "reportKey" FROM "report_export_jobs" WHERE "id" = ${job.id}::uuid FOR UPDATE`;
      // Lost the lease (another run reclaimed it): leave the job alone.
      const [lease] = await tx.$queryRaw<Array<{ owner: string | null }>>`SELECT "leaseOwner" AS owner FROM "report_export_jobs" WHERE "id" = ${job.id}::uuid`;
      if (!cur || cur.status !== 'RUNNING' || lease?.owner !== opts.workerRunId) return;
      const at = floorMs(opts.now());
      if (produced) {
        await tx.reportExportArtifact.create({ data: { jobId: job.id, content: produced.content, contentSha256: produced.sha256, byteCount: produced.content.length, createdAt: at } });
        await tx.reportExportJob.update({
          where: { id: job.id },
          data: {
            status: 'READY',
            leaseOwner: null,
            leaseUntil: null,
            rowCount: produced.rowCount,
            byteCount: produced.content.length,
            contentSha256: produced.sha256,
            completedAt: at,
            expiresAt: new Date(at.getTime() + job.retentionHours * 3_600_000),
            version: cur.version + 1,
          },
        });
        await audit(tx, A8A9_AUDIT.EXPORT_JOB_COMPLETED, job.id, 'SUCCESS', { exportKind: job.kind, report: job.reportKey, rows: produced.rowCount, bytes: produced.content.length, contentDigest: produced.sha256, retentionHours: job.retentionHours });
        s.ready += 1;
      } else if (failure === 'SOURCE_QUERY_FAILED' && cur.attempts < A8A9_LIMITS.exportAttemptsMax) {
        await tx.reportExportJob.update({ where: { id: job.id }, data: { status: 'QUEUED', leaseOwner: null, leaseUntil: null, version: cur.version + 1 } });
        s.requeued += 1;
      } else {
        const code = failure ?? 'SOURCE_QUERY_FAILED';
        await tx.reportExportJob.update({ where: { id: job.id }, data: { status: 'FAILED', failureCode: code, leaseOwner: null, leaseUntil: null, completedAt: at, version: cur.version + 1 } });
        await audit(tx, A8A9_AUDIT.EXPORT_JOB_FAILED, job.id, 'FAILED', { exportKind: job.kind, report: job.reportKey, failure: code, attempts: cur.attempts }, code);
        s.failed += 1;
      }
    });
  }
  return s;
}

export async function runExportWorker(env: NodeJS.ProcessEnv, opts: ExportRunOptions = {}): Promise<ExportRunSummary> {
  const cfg = parseA8A9Config(env);
  if (!cfg.effective.EXPORT_WORKER) throw new ExportWorkerError('EXPORT_WORKER_DISABLED', `${A8A9_FLAGS.EXPORT_WORKER} is not approved-v1; nothing was done.`);
  const url = env.EXPORT_WORKER_DATABASE_URL;
  if (!url) throw new ExportWorkerError('WORKER_DATABASE_URL_REQUIRED', 'EXPORT_WORKER_DATABASE_URL is required (the export worker never uses DATABASE_URL).');
  const role = env.EXPORT_WORKER_ROLE || 'starfetch_export_worker';
  const maxJobs = opts.maxJobs ?? 5;
  if (!Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 20) throw new ExportWorkerError('INVALID_ARGUMENT', '--max-jobs must be an integer 1–20.');
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    await assertExportWorkerRole(db, role);
    const workerRunId = `ew-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    return await runExportPass(db, { maxJobs, now: opts.now ?? (() => new Date()), workerRunId });
  } finally {
    await db.$disconnect();
  }
}
