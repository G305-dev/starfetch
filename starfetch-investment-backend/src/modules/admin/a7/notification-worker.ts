import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { parseA7Config } from './a7-config';
import { A7MailTransport, messageIdDomain, parseSmtpConfig, SmtpA7MailTransport } from './a7-mail-transport';
import { A7_FLAGS, A7_LIMITS } from './a7.constants';
import { DEFAULT_DISPATCH_OPTIONS, DispatchSummary, NotificationDispatcher } from './notification-dispatcher';

/**
 * Phase A7 — the isolated notification worker job (`admin-cli notifications-dispatch`). There is NO HTTP endpoint: the
 * job runs from a restricted GitHub Actions workflow (or any operator-run shell), so nothing is exposed through the
 * admin or investor gateways. Its "secret" is a dedicated database credential for the dedicated role
 * `starfetch_notification_worker` (NOTIFICATION_WORKER_DATABASE_URL), separate from the runtime, CLI, auditor and
 * provisioner credentials. The job refuses to run:
 *   - unless NOTIFICATION_DISPATCH_ENABLED=approved-v1 (nothing is connected or read otherwise);
 *   - without NOTIFICATION_WORKER_DATABASE_URL (it never falls back to DATABASE_URL);
 *   - when the connected role is not the configured worker role, or holds any privilege it must not have
 *     (ledger / journal / staff / custody / audit writes, superuser, BYPASSRLS).
 */
export class NotificationWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface WorkerRunOptions {
  batchSize?: number;
  timeBudgetSeconds?: number;
  maxBatches?: number;
  /** Tests inject a fake SMTP sink; production builds the SMTP adapter from the SMTP_* variables. */
  transport?: A7MailTransport | null;
  /** Stop request (the CLI wires SIGTERM / SIGINT): nothing new is claimed; in-flight sends finish and are recorded. */
  signal?: AbortSignal;
}

const FORBIDDEN_WRITES = [
  'ledger_journals',
  'ledger_entries',
  'ledger_reservations',
  'financial_transactions',
  'financial_settlements',
  'investments',
  'products',
  'staff_accounts',
  'staff_role_assignments',
  'admin_approval_requests',
  'admin_audit_events',
  'bank_account_records',
  'notification_templates',
  'notification_template_versions',
  'notification_request_versions',
  'notification_settings_versions',
  'notification_events',
] as const;

/** Verifies the connected role is exactly the dedicated, least-privileged worker role. */
export async function assertWorkerRole(db: PrismaClient, expectedRole: string): Promise<void> {
  const [me] = await db.$queryRaw<Array<{ role: string; plain: boolean }>>`
    SELECT current_user::text AS role,
           (NOT r."rolsuper" AND NOT r."rolbypassrls" AND NOT r."rolcreaterole" AND NOT r."rolcreatedb" AND NOT r."rolreplication"
            AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m."member" = r."oid")
            AND NOT has_schema_privilege(current_user, 'admin_authz', 'USAGE')) AS plain
      FROM pg_roles r WHERE r."rolname" = current_user`;
  if (!me || me.role !== expectedRole || !me.plain) {
    throw new NotificationWorkerError('WORKER_ROLE_REQUIRED', 'The worker must connect as the dedicated notification worker role.');
  }
  const over = await db.$queryRaw<Array<{ t: string }>>`
    SELECT t FROM unnest(${[...FORBIDDEN_WRITES]}::text[]) AS t
     WHERE to_regclass(format('public.%I', t)) IS NOT NULL
       AND (has_table_privilege(format('public.%I', t), 'INSERT') OR has_table_privilege(format('public.%I', t), 'UPDATE')
            OR has_table_privilege(format('public.%I', t), 'DELETE') OR has_table_privilege(format('public.%I', t), 'TRUNCATE'))`;
  if (over.length > 0) {
    throw new NotificationWorkerError('WORKER_ROLE_OVERPRIVILEGED', `The worker role holds write privileges it must not have (${over.length} relation(s)); refusing to run.`);
  }
  // Effective (direct or PUBLIC) destructive rights anywhere, sequence rights, CREATE on public, callable SECURITY DEFINER.
  const [x] = await db.$queryRaw<Array<{ n: number }>>`
    SELECT ((SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
              WHERE s.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                AND (has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE') OR has_table_privilege(c.oid, 'TRIGGER') OR has_table_privilege(c.oid, 'REFERENCES')))
          + (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
              WHERE s.nspname = 'public' AND c.relkind = 'S' AND (has_sequence_privilege(c.oid, 'USAGE') OR has_sequence_privilege(c.oid, 'UPDATE')))
          + (SELECT count(*) FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
              WHERE p.prosecdef AND p.prorettype <> 'trigger'::regtype AND s.nspname NOT IN ('pg_catalog', 'information_schema')
                AND has_schema_privilege(s.oid, 'USAGE') AND has_function_privilege(p.oid, 'EXECUTE'))
          + (CASE WHEN has_schema_privilege('public', 'CREATE') THEN 1 ELSE 0 END))::int AS n`;
  if (!x || x.n !== 0) {
    throw new NotificationWorkerError('WORKER_ROLE_OVERPRIVILEGED', `The worker role holds destructive, sequence, schema or function privileges it must not have (${x?.n ?? '?'}); refusing to run.`);
  }
}

function bounded(v: number | undefined, def: number, min: number, max: number, name: string): number {
  if (v === undefined) return def;
  if (!Number.isInteger(v) || v < min || v > max) throw new NotificationWorkerError('INVALID_ARGUMENT', `${name} must be an integer ${min}–${max}.`);
  return v;
}

export async function runNotificationWorker(env: NodeJS.ProcessEnv, opts: WorkerRunOptions = {}): Promise<DispatchSummary> {
  const cfg = parseA7Config(env);
  if (!cfg.dispatch) throw new NotificationWorkerError('DISPATCH_DISABLED', `${A7_FLAGS.DISPATCH} is not approved-v1; nothing was done.`);
  const url = env.NOTIFICATION_WORKER_DATABASE_URL;
  if (!url) throw new NotificationWorkerError('WORKER_DATABASE_URL_REQUIRED', 'NOTIFICATION_WORKER_DATABASE_URL is required (the worker never uses DATABASE_URL).');
  const role = env.NOTIFICATION_WORKER_ROLE || 'starfetch_notification_worker';
  const batchSize = bounded(opts.batchSize, DEFAULT_DISPATCH_OPTIONS.batchSize, 1, A7_LIMITS.claimBatchMax, '--batch-size');
  const budget = bounded(opts.timeBudgetSeconds, DEFAULT_DISPATCH_OPTIONS.timeBudgetMs / 1000, 5, 280, '--time-budget-seconds');
  const maxBatches = bounded(opts.maxBatches, DEFAULT_DISPATCH_OPTIONS.maxBatches, 1, 200, '--max-batches');
  const smtpCfg = parseSmtpConfig(env);
  // E-mail requested with an invalid / insecure relay configuration: refuse the whole run (fail closed, names only).
  if (env[A7_FLAGS.EMAIL] === 'approved-v1' && smtpCfg.configured && !smtpCfg.settings && opts.transport === undefined) {
    throw new NotificationWorkerError('SMTP_CONFIG_INVALID', `The SMTP configuration is invalid or insecure (${smtpCfg.problems.join(', ')}); nothing was sent.`);
  }
  const smtp = smtpCfg.settings;
  const transport = opts.transport !== undefined ? opts.transport : cfg.email && smtp ? new SmtpA7MailTransport(smtp) : null;
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    await assertWorkerRole(db, role);
    const d = new NotificationDispatcher(db, transport, {
      batchSize,
      leaseSeconds: DEFAULT_DISPATCH_OPTIONS.leaseSeconds,
      fanoutPageSize: DEFAULT_DISPATCH_OPTIONS.fanoutPageSize,
      timeBudgetMs: budget * 1000,
      concurrency: DEFAULT_DISPATCH_OPTIONS.concurrency,
      maxBatches,
      emailEnabled: cfg.email && transport !== null,
      marketingDelivery: cfg.marketingDelivery,
      messageIdDomain: messageIdDomain(smtp?.from ?? 'no-reply@starfetch.local'),
      workerRunId: `nw-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`,
      sendTimeoutMs: smtp?.timeoutMs ?? DEFAULT_DISPATCH_OPTIONS.sendTimeoutMs,
      signal: opts.signal,
    });
    return await d.run();
  } finally {
    transport?.close();
    await db.$disconnect();
  }
}
