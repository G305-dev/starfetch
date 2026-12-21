import { openSync, closeSync, readFileSync, statSync, writeSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { parseAdminRuntime } from '../modules/admin/config/admin-config.service';
import {
  AdminCliError,
  approveSuperAdminDefinition,
  bootstrapSuperAdmins,
  emergencySuspend,
  purgeExpiredNonces,
  reissueBootstrapInvitation,
  verifyAuditChain,
} from '../modules/admin/cli/admin-cli.operations';
import { IssuedCredentials, issueProvisionedCredentials, reissueProvisionedCredentials } from '../modules/admin/cli/admin-cli.governance';
import { claimCredentialFiles, closeAll, credentialFileDeliverer, discard, invitationUrlBase } from '../modules/admin/cli/credential-delivery';
import { AdminAuditService } from '../modules/admin/audit/admin-audit.service';
import { systemClock } from '../modules/admin/core/admin-clock';
import {
  approveWithAuthority,
  describeEmergencyRequest,
  EmergencyDeps,
  EmergencyRecoveryError,
  prepareApprovalStatement,
  prepareRequestStatement,
  requestWithAuthority,
} from '../modules/admin/governance/emergency-recovery';
import { parseRecoveryAuthorityConfig } from '../modules/admin/governance/recovery-authority';
import { PermissionResolver } from '../modules/admin/rbac/permission.resolver';
import { mfaKeyRetirementCheck, mfaKeyUsage, mfaReencrypt } from '../modules/admin/cli/mfa-reencrypt.operations';
import { RecoveryCodeHasher } from '../modules/admin/crypto/recovery-code.hasher';
import { AuthzEvidenceSealer } from '../modules/admin/authz/authz-evidence';
import { BackfillError, BackfillSummary, runAccountBackfill, verifyAccountBackfill } from '../modules/admin/investor-accounts/account-backfill';
import { NotificationWorkerError, runNotificationWorker } from '../modules/admin/a7/notification-worker';
import { ExportWorkerError, runExportWorker } from '../modules/admin/a8a9/export-worker';

/**
 * Starfetch admin operator CLI (Phase A1). Build, then:
 *
 *   node dist/admin-cli/main.js bootstrap --i-am-the-authorized-operator \
 *     --operator "<name>" --approval-ref "<ref>" \
 *     --staff "<email>|<Display Name>" --staff "<email>|<Display Name>"
 *   node dist/admin-cli/main.js approve-super-admin-definition --i-am-the-authorized-operator --operator … --approval-ref …   (once; H-08)
 *   node dist/admin-cli/main.js bootstrap-reissue --i-am-the-authorized-operator --operator … --approval-ref … --email <email>
 *   node dist/admin-cli/main.js suspend --i-am-the-authorized-operator --operator … --approval-ref … --email <email> --reason "<text>" [--acknowledge-last-super-admin]
 *   node dist/admin-cli/main.js mfa-key-usage
 *   node dist/admin-cli/main.js mfa-reencrypt [--i-am-the-authorized-operator] --from <kid> --to <kid> [--dry-run] [--batch-size N≤500] [--max-batches N] --operator … --approval-ref …
 *   node dist/admin-cli/main.js mfa-key-retirement-check --key <kid>
 *   node dist/admin-cli/main.js purge-nonces
 *   node dist/admin-cli/main.js verify-audit-chain
 *
 * Phase A2 (credentials for an APPROVED invitation / MFA reset / recovery; the API never returns them):
 *   node dist/admin-cli/main.js staff-credentials-issue --i-am-the-authorized-operator --operator … --approval-ref … \
 *     --email <email> --link-file <new path> --pin-file <new path>          (or --token-file instead of --link-file)
 *   node dist/admin-cli/main.js staff-credentials-reissue … same flags … --reason "<why the first delivery failed>"
 *   Writes the COMPLETE invitation URL (ADMIN_INVITATION_URL_BASE#invitation=<token>) and the enrolment PIN to two
 *   NEW owner-only files in a private directory, inside the issuing transaction (any write failure rolls the issue
 *   back). On Windows the ACL is set with icacls and verified. Nothing secret is printed.
 *
 * Phase A2 emergency recovery (A2-06; disabled unless ADMIN_EMERGENCY_RECOVERY_ENABLED=approved-v1):
 *   recovery-authority-describe  --request-id <id>
 *   recovery-authority-statement --request-id <id> --key-id <authority key> [--valid-hours 1-72] --out <new file>
 *   recovery-authority-approve   --i-am-the-authorized-operator --operator … --approval-ref … --statement-file <f>
 *                                --signature-file <f> --reason "<text>" --identity-verified-by-authority
 *   Total lockout only (no staff member can make the request):
 *   recovery-authority-request-statement --email <e> --recovery-record <id> --identity-method <M> --identity-ref <ref>
 *                                --reason "<text>" --key-id <authority A> [--valid-hours] --out <new file>
 *   recovery-authority-request   --i-am-the-authorized-operator --operator … --approval-ref … --statement-file <f>
 *                                --signature-file <f> --email … --recovery-record … --identity-method … --identity-ref … --reason …
 *
 * Phase A3 investment-account backfill (run with the DATABASE OWNER credential — the runtime and CLI roles cannot write
 * backfill runs — and the same authz evidence key as the backend):
 *   investment-accounts-backfill --dry-run --operator … --approval-ref <change ref>          (same code, rolled back)
 *   investment-accounts-backfill --i-am-the-authorized-operator --operator … --approval-ref <change ref>
 *   investment-accounts-reconcile --i-am-the-authorized-operator --operator … --approval-ref <run ref>
 *                                     (recurring provisioning run; same engine; needs a completed backfill)
 *   investment-accounts-backfill-verify                         (read-only report incl. provisioning backlog; exit 3 if not ok)
 *   Never activates an account; ambiguous ownership is quarantined; the run verifies itself before it commits.
 *
 * Phase A7 notification worker (isolated job; disabled unless NOTIFICATION_DISPATCH_ENABLED=approved-v1). Connects ONLY
 * with NOTIFICATION_WORKER_DATABASE_URL as the dedicated starfetch_notification_worker role (never DATABASE_URL):
 *   notifications-dispatch [--batch-size 1-50] [--time-budget-seconds 5-280] [--max-batches 1-200]
 *   Prints a JSON summary (counts and request ids only; no addresses or content). Exit 0 = ran, 2 = refused.
 *
 * Mutating commands require the per-invocation operator flag and an approval reference. The A1 bootstrap commands
 * print their one-time tokens/PINs to this terminal once; the A2 credential commands never print secrets and write
 * them only to the two owner-only files described above. Each person's two credentials go through two different
 * channels. Do not run against production without David's approval.
 */

type Args = { command: string; flags: Map<string, string[]> };

function parse(argv: string[]): Args {
  const [command = '', ...rest] = argv;
  const flags = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (!a.startsWith('--')) throw new AdminCliError('INVALID_ARGUMENT', `Unexpected argument: ${a}`);
    const name = a.slice(2);
    const next = rest[i + 1];
    const value = next !== undefined && !next.startsWith('--') ? (i += 1, next) : 'true';
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { command, flags };
}

function optionalInt(args: Args, name: string): number | undefined {
  const v = args.flags.get(name);
  if (!v) return undefined;
  if (v.length !== 1 || !/^[0-9]{1,6}$/.test(v[0])) throw new AdminCliError('INVALID_ARGUMENT', `--${name} must be a positive integer given once.`);
  return Number(v[0]);
}

function one(args: Args, name: string): string {
  const v = args.flags.get(name);
  if (!v || v.length !== 1 || v[0] === 'true') throw new AdminCliError('INVALID_ARGUMENT', `--${name} is required exactly once.`);
  return v[0];
}

function requireOperator(args: Args): void {
  if (args.flags.get('i-am-the-authorized-operator')?.[0] !== 'true') {
    throw new AdminCliError('OPERATOR_FLAG_REQUIRED', 'Mutating commands require --i-am-the-authorized-operator on every invocation.');
  }
}

/** A2-FAS: the operator CLI seals its own governance effects with the authz evidence key (same key as the backend). */
function sealerFromEnv(): AuthzEvidenceSealer {
  const rt = enabledRuntime();
  return new AuthzEvidenceSealer(rt.authzEvidenceKeyId, rt.authzEvidenceKey);
}

function hasherFromEnv(): RecoveryCodeHasher {
  return new RecoveryCodeHasher(enabledRuntime().recoveryCodeSecret);
}

/** Every mutating command requires a complete, enabled admin configuration in this process. */
function enabledRuntime() {
  const rt = parseAdminRuntime(process.env);
  if (rt.state !== 'enabled') {
    throw new AdminCliError(
      'ADMIN_NOT_ENABLED',
      rt.state === 'disabled'
        ? 'The admin runtime is disabled (ADMIN_API_ENABLED / ADMIN_API_RELEASE_APPROVED).'
        : `The admin runtime is misconfigured: ${rt.problems.join(', ')}`,
    );
  }
  return rt;
}

function emergencyDeps(db: PrismaClient): EmergencyDeps {
  return {
    db,
    authority: parseRecoveryAuthorityConfig(process.env),
    audit: new AdminAuditService(db as never),
    resolver: new PermissionResolver(db as never, systemClock),
    now: () => new Date(),
    // Lazy: read-only commands (describe / prepare) keep working without the enabled runtime.
    sealer: { seal: (...a) => sealerFromEnv().seal(...a) },
  };
}

function requestArgs(args: Args) {
  return {
    email: one(args, 'email'),
    recoveryRecordId: one(args, 'recovery-record'),
    identityMethod: one(args, 'identity-method'),
    identityReference: one(args, 'identity-ref'),
    reason: one(args, 'reason'),
  };
}

/** Statements and signatures are small text files; refuse anything else. */
function readSmallFile(path: string): string {
  const st = statSync(path);
  if (!st.isFile() || st.size > 4096) throw new AdminCliError('INVALID_ARGUMENT', `${path} is not a small text file.`);
  return readFileSync(path, 'utf8');
}

/** Non-secret output (statements): exclusive create so nothing is overwritten. */
function writeNewFile(path: string, content: string): void {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o644);
  } catch (e) {
    throw new AdminCliError('OUTPUT_FILE_EXISTS', `Cannot create ${path} (it must not exist yet): ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

function printBackfill(r: BackfillSummary): void {
  console.log(`${r.dryRun ? 'DRY RUN (rolled back, nothing written)' : `${r.mode === 'RECONCILIATION' ? 'Reconciliation' : 'Backfill'} committed`} mode=${r.mode} run=${r.runId} change=${r.changeReference}`);
  console.log(`  accounts created: INDIVIDUAL=${r.accountsCreated.INDIVIDUAL} JOINT=${r.accountsCreated.JOINT} CORPORATE=${r.accountsCreated.CORPORATE} (all PENDING_ACTIVATION)`);
  console.log(`  portfolios linked: ${r.portfoliosLinked}; skipped: ${JSON.stringify(r.skipped)}`);
  console.log(`  quarantined: ${JSON.stringify(r.quarantined)}`);
  console.log(`  coverage: ${JSON.stringify(r.coverage)}`);
  // Per currency: amounts in different currencies are never added together.
  console.log(`  financial totals before=${JSON.stringify(r.before)} after=${JSON.stringify(r.after)}`);
  console.log(`  verification: ${r.verification.ok ? 'OK' : `FAILED — ${r.verification.failures.join('; ')}`}`);
  console.log(`  rollback reference: BACKFILL:${r.runId}`);
}

async function run(args: Args, db: PrismaClient): Promise<void> {
  switch (args.command) {
    case 'bootstrap': {
      requireOperator(args);
      const staff = (args.flags.get('staff') ?? []).map((s) => {
        const [email, ...name] = s.split('|');
        return { email: email ?? '', displayName: name.join('|') };
      });
      const r = await bootstrapSuperAdmins(db, hasherFromEnv(), {
        operatorLabel: one(args, 'operator'),
        approvalReference: one(args, 'approval-ref'),
        identities: staff,
        sealer: sealerFromEnv(),
      });
      console.log('Bootstrap invitations issued (Super Admin authority stays inactive until each person enrols MFA).');
      for (const s of r.staff) {
        console.log(`\n${s.displayName} <${s.email}>  staffId=${s.staffId}  expires=${s.invitation.expiresAt.toISOString()}`);
        console.log(`  CHANNEL A (email/link) invitation token: ${s.invitation.invitationToken}`);
        console.log(`  CHANNEL B (phone/in person) enrolment PIN: ${s.invitation.enrolmentPin}`);
      }
      console.log('\nNever send the token and the PIN through the same channel. This output is not stored anywhere.');
      return;
    }
    case 'approve-super-admin-definition': {
      requireOperator(args);
      enabledRuntime();
      const r = await approveSuperAdminDefinition(db, { operatorLabel: one(args, 'operator'), approvalReference: one(args, 'approval-ref'), sealer: sealerFromEnv() });
      console.log(
        `Super Admin definition v${r.version} APPROVED (copied as-is from baseline v${r.baselineVersion}; ${r.permissionCount} permissions; approvalId=${r.approvalId}). This command cannot run again.`,
      );
      return;
    }
    case 'bootstrap-reissue': {
      requireOperator(args);
      const r = await reissueBootstrapInvitation(db, hasherFromEnv(), {
        email: one(args, 'email'),
        operatorLabel: one(args, 'operator'),
        approvalReference: one(args, 'approval-ref'),
      });
      console.log(`Invitation re-issued for staffId=${r.staffId} (expires ${r.invitation.expiresAt.toISOString()}).`);
      console.log(`  CHANNEL A invitation token: ${r.invitation.invitationToken}`);
      console.log(`  CHANNEL B enrolment PIN: ${r.invitation.enrolmentPin}`);
      return;
    }
    case 'staff-credentials-issue':
    case 'staff-credentials-reissue': {
      requireOperator(args);
      enabledRuntime();
      const reissue = args.command === 'staff-credentials-reissue';
      const tokenOnly = args.flags.has('token-file');
      if (tokenOnly === args.flags.has('link-file')) throw new AdminCliError('INVALID_ARGUMENT', 'Give exactly one of --link-file (complete invitation URL) or --token-file (token only).');
      const firstPath = one(args, tokenOnly ? 'token-file' : 'link-file');
      const pinPath = one(args, 'pin-file');
      const base = tokenOnly ? null : invitationUrlBase(process.env.ADMIN_INVITATION_URL_BASE, process.env.NODE_ENV);
      // Claim both files BEFORE anything is issued: private directory, exclusive create, owner-only ACL.
      const files = claimCredentialFiles(firstPath, pinPath);
      const deliver = credentialFileDeliverer(files, base);
      const common = { email: one(args, 'email'), operatorLabel: one(args, 'operator'), issueReference: one(args, 'approval-ref'), deliveryMode: (tokenOnly ? 'TOKEN' : 'LINK') as 'LINK' | 'TOKEN' };
      let r: IssuedCredentials & { reissueCount?: number };
      try {
        r = reissue
          ? await reissueProvisionedCredentials(db, hasherFromEnv(), { ...common, reason: one(args, 'reason') }, deliver)
          : await issueProvisionedCredentials(db, hasherFromEnv(), common, deliver);
      } catch (e) {
        discard(files); // nothing was committed: the ticket is unchanged and no credential exists
        throw e;
      }
      closeAll(files);
      console.log(`Credentials ${reissue ? `RE-ISSUED (#${r.reissueCount}; every earlier link and PIN for this person is void)` : 'issued'} for staffId=${r.staffId} (${r.purpose}, ticket ${r.ticketId}); invitation expires ${r.invitation.expiresAt.toISOString()}.`);
      console.log(`  ${tokenOnly ? 'Invitation TOKEN only' : 'Invitation link'} -> ${files[0].path}`);
      console.log(`  Enrolment PIN -> ${files[1].path}`);
      console.log('  Deliver the two files through two DIFFERENT channels, then delete both (see the operator runbook).');
      return;
    }
    case 'recovery-authority-describe': {
      console.log(JSON.stringify(await describeEmergencyRequest(emergencyDeps(db), one(args, 'request-id')), null, 2));
      return;
    }
    case 'recovery-authority-statement': {
      const { statement, fields } = await prepareApprovalStatement(emergencyDeps(db), { requestId: one(args, 'request-id'), keyId: one(args, 'key-id'), validHours: optionalInt(args, 'valid-hours') });
      writeNewFile(one(args, 'out'), statement);
      console.log(`APPROVE statement for request ${fields.requestId} written to ${one(args, 'out')} (valid until ${fields.statementExpiresAt}). The authority reviews it and signs it OFFLINE.`);
      return;
    }
    case 'recovery-authority-approve': {
      requireOperator(args);
      enabledRuntime();
      const r = await approveWithAuthority(emergencyDeps(db), {
        statement: readSmallFile(one(args, 'statement-file')),
        signature: readSmallFile(one(args, 'signature-file')),
        reason: one(args, 'reason'),
        identityVerifiedByAuthority: args.flags.get('identity-verified-by-authority')?.[0] === 'true',
        operator: one(args, 'operator'),
        approvalReference: one(args, 'approval-ref'),
      });
      console.log(`Emergency recovery APPROVED by authority ${String(r.authorityId)} for staffId=${String(r.targetStaffId)} (request ${String(r.approvalRequestId)}).`);
      console.log(`  All sessions, authenticators, recovery codes and earlier invitations are revoked. Credential ticket ${String(r.ticketId)} is OPEN:`);
      console.log('  issue it with staff-credentials-issue; the person must set a NEW password and enrol a NEW authenticator.');
      return;
    }
    case 'recovery-authority-request-statement': {
      const { statement, fields } = await prepareRequestStatement(emergencyDeps(db), { ...requestArgs(args), keyId: one(args, 'key-id'), validHours: optionalInt(args, 'valid-hours') });
      writeNewFile(one(args, 'out'), statement);
      console.log(`REQUEST statement (request id ${fields.requestId}) written to ${one(args, 'out')} (valid until ${fields.statementExpiresAt}). Authority ${fields.keyId} signs it OFFLINE.`);
      return;
    }
    case 'recovery-authority-request': {
      requireOperator(args);
      enabledRuntime();
      const r = await requestWithAuthority(emergencyDeps(db), {
        ...requestArgs(args),
        statement: readSmallFile(one(args, 'statement-file')),
        signature: readSmallFile(one(args, 'signature-file')),
        operator: one(args, 'operator'),
        approvalReference: one(args, 'approval-ref'),
      });
      console.log(`Emergency recovery REQUEST ${String(r.approvalRequestId)} recorded (maker: authority ${String(r.makerAuthority)}). Cool-off ends ${String(r.coolOffEndsAt)}; a DIFFERENT authority approves after that. Expires ${String(r.expiresAt)}.`);
      return;
    }
    case 'suspend': {
      requireOperator(args);
      const r = await emergencySuspend(db, {
        email: one(args, 'email'),
        reason: one(args, 'reason'),
        operatorLabel: one(args, 'operator'),
        approvalReference: one(args, 'approval-ref'),
        acknowledgeLastSuperAdmin: args.flags.get('acknowledge-last-super-admin')?.[0] === 'true',
      });
      console.log(`Suspended staffId=${r.staffId}; sessions revoked: ${r.sessionsRevoked}.`);
      if (r.wasLastActiveSuperAdmin) console.log('WARNING: no active Super Admin remains. Recovery requires the A2 procedure; no bypass exists.');
      return;
    }
    case 'mfa-key-usage': {
      const r = await mfaKeyUsage(db, enabledRuntime().mfaKeyring);
      console.log(`Current key: ${r.current}`);
      for (const u of r.usage) console.log(`  ${u.keyVersion}${u.configured ? '' : ' (NOT CONFIGURED)'}  ${u.status}: ${u.rows}`);
      if (r.rowsOnUnknownKeys > 0) {
        console.log(`WARNING: ${r.rowsOnUnknownKeys} row(s) use a key that is not in the keyring. Investigate before rotating.`);
        process.exitCode = 3;
      }
      return;
    }
    case 'mfa-reencrypt': {
      const dryRun = args.flags.get('dry-run')?.[0] === 'true';
      if (!dryRun) requireOperator(args);
      const r = await mfaReencrypt(db, {
        keyring: enabledRuntime().mfaKeyring,
        from: one(args, 'from'),
        to: one(args, 'to'),
        dryRun,
        batchSize: optionalInt(args, 'batch-size'),
        maxBatches: optionalInt(args, 'max-batches'),
        operatorLabel: one(args, 'operator'),
        approvalReference: one(args, 'approval-ref'),
      });
      console.log(
        `${r.dryRun ? 'DRY RUN (nothing written)' : 'Re-encryption'} ${r.from} -> ${r.to}: batches=${r.batches} scanned=${r.scanned} migrated=${r.migrated} ` +
          `skippedConcurrent=${r.skippedConcurrent} failed=${r.failed.length} remainingOnSource=${r.remainingOnSource}`,
      );
      for (const id of r.failed) console.log(`  DECRYPT_FAILED factorId=${id}`);
      if (r.failed.length > 0 || (!r.dryRun && r.remainingOnSource > 0)) process.exitCode = 3;
      return;
    }
    case 'mfa-key-retirement-check': {
      const r = await mfaKeyRetirementCheck(db, enabledRuntime().mfaKeyring, one(args, 'key'));
      if (r.allowed) console.log(`Key ${r.key} MAY be removed from the keyring (no dependent rows, not current).`);
      else {
        console.log(`Key ${r.key} must NOT be removed: ${r.reason}${r.reason === 'ROWS_DEPEND_ON_KEY' ? ` (${r.dependentRows})` : ''}.`);
        process.exitCode = 3;
      }
      return;
    }
    case 'investment-accounts-backfill':
    case 'investment-accounts-reconcile': {
      // backfill  = the one-off initial run; reconcile = the recurring provisioning run (same engine and rules;
      // refused until a backfill has completed). Both need the provisioning credential (or the DB owner); the runtime
      // and admin CLI roles cannot record runs.
      const mode = args.command === 'investment-accounts-reconcile' ? 'RECONCILIATION' : 'BACKFILL';
      const dryRun = args.flags.get('dry-run')?.[0] === 'true';
      if (!dryRun) requireOperator(args);
      const privileged = await db.$queryRaw<Array<{ ok: boolean }>>`SELECT has_table_privilege('investment_account_backfill_runs', 'INSERT') AS ok`;
      if (!privileged[0]?.ok) {
        throw new AdminCliError(
          'BACKFILL_REQUIRES_OWNER',
          'Provisioning runs need the account-provisioning credential (or the database owner) in DATABASE_URL; this role cannot record backfill runs.',
        );
      }
      try {
        const r = await runAccountBackfill(db, { changeReference: one(args, 'approval-ref'), operator: one(args, 'operator'), dryRun, sealer: sealerFromEnv(), mode });
        printBackfill(r);
      } catch (e) {
        if (e instanceof BackfillError) {
          if (e.summary) printBackfill(e.summary);
          throw new AdminCliError(e.code, `${e.message} (nothing was committed)`);
        }
        throw e;
      }
      return;
    }
    case 'investment-accounts-backfill-verify': {
      const r = await verifyAccountBackfill(db);
      console.log(JSON.stringify(r, null, 2));
      if (!r.ok) process.exitCode = 3;
      return;
    }
    case 'notifications-dispatch': {
      // Uses its own worker connection; the default client (DATABASE_URL) is never touched by this command.
      // SIGTERM / SIGINT: stop claiming; in-flight sends finish and are recorded (an abandoned one becomes UNCERTAIN on lease expiry).
      const stop = new AbortController();
      const onSignal = () => stop.abort();
      process.once('SIGTERM', onSignal);
      process.once('SIGINT', onSignal);
      try {
        const summary = await runNotificationWorker(process.env, {
          batchSize: optionalInt(args, 'batch-size'),
          timeBudgetSeconds: optionalInt(args, 'time-budget-seconds'),
          maxBatches: optionalInt(args, 'max-batches'),
          signal: stop.signal,
        });
        console.log(JSON.stringify(summary));
      } finally {
        process.off('SIGTERM', onSignal);
        process.off('SIGINT', onSignal);
      }
      return;
    }
    case 'exports-run': {
      // Phase A8: one bounded export pass with its own worker connection (EXPORT_WORKER_DATABASE_URL); no scheduler.
      if (args.flags.get('once')?.[0] !== 'true') throw new AdminCliError('INVALID_ARGUMENT', 'exports-run requires --once (there is no daemon mode).');
      const summary = await runExportWorker(process.env, { maxJobs: optionalInt(args, 'max-jobs') });
      console.log(JSON.stringify(summary));
      return;
    }
    case 'purge-nonces': {
      console.log(`Expired nonces deleted: ${await purgeExpiredNonces(db)}`);
      return;
    }
    case 'verify-audit-chain': {
      const broken = await verifyAuditChain(db);
      if (broken === null) console.log('Admin audit chain intact.');
      else {
        console.log(`Admin audit chain BROKEN at sequence ${broken.toString()}.`);
        process.exitCode = 3;
      }
      return;
    }
    default:
      throw new AdminCliError(
        'INVALID_ARGUMENT',
        'Commands: bootstrap | approve-super-admin-definition | bootstrap-reissue | staff-credentials-issue | staff-credentials-reissue | suspend | ' +
          'recovery-authority-describe | recovery-authority-statement | recovery-authority-approve | recovery-authority-request-statement | recovery-authority-request | ' +
          'mfa-key-usage | mfa-reencrypt | mfa-key-retirement-check | purge-nonces | verify-audit-chain | ' +
          'investment-accounts-backfill | investment-accounts-reconcile | investment-accounts-backfill-verify | notifications-dispatch | exports-run --once',
      );
  }
}

async function main(): Promise<void> {
  const db = new PrismaClient();
  try {
    await run(parse(process.argv.slice(2)), db);
  } catch (e) {
    if (e instanceof AdminCliError || e instanceof EmergencyRecoveryError || e instanceof NotificationWorkerError || e instanceof ExportWorkerError) {
      console.error(`${e.code}: ${e.message}`);
      process.exitCode = 2;
    } else {
      console.error('Unexpected failure; no partial changes were committed by transactional commands.');
      process.exitCode = 1;
    }
  } finally {
    await db.$disconnect();
  }
}

void main();
