// CI gate (A2-13): production dependency audit with an explicit, expiring allowlist.
// Run from the backend directory: npm run security:audit   (or: node scripts/security/check-prod-audit.mjs)
// Works on Linux, macOS and Windows (PowerShell 5.1 / 7, cmd): npm is run as `node <npm-cli.js>` without a shell —
// see resolveNpmInvocation in audit-gate-lib.mjs. Self-test: npm run security:audit:selftest
//
// Fails (exit 1) when `npm audit --omit=dev` reports ANY advisory that is not allowlisted below, when an allowlisted
// advisory exceeds its approved severity, when an allowlist entry has passed its review date, or when the audit
// cannot be run or parsed (fail closed). Dev-only findings are out of scope for this gate (they never ship).
// The allowlist is a security decision: change it only with a recorded approval (see DEPENDENCY_SECURITY_REMEDIATION.md).
import { execFileSync } from 'node:child_process';
import { evaluateAudit, parseAuditOutput, resolveNpmInvocation } from './audit-gate-lib.mjs';

const ALLOW = {
  // @nestjs/core <= 11.1.17: SSE message.type/id newline injection (SseStream). The app has no @Sse endpoint (guarded by
  // src/common/security/dependency-security.spec.ts). Fix requires NestJS 11 (major) — out of scope for A2.
  'GHSA-36xv-jgw5-4q75': { maxSeverity: 'moderate', packages: ['@nestjs/core', '@nestjs/platform-express'], reviewBy: '2027-03-31' },
};

function fail(message) {
  console.error(`security:audit FAILED — ${message}. Failing closed.`);
  process.exit(1);
}

const inv = resolveNpmInvocation({ platform: process.platform, execPath: process.execPath, env: process.env }, ['audit', '--omit=dev', '--json']);
if ('error' in inv) fail(inv.error);

let raw;
try {
  raw = execFileSync(inv.file, inv.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, windowsHide: true, shell: false });
} catch (e) {
  // npm audit exits 1 when it finds anything; the JSON is still on stdout. A spawn failure has no stdout at all.
  if (typeof e?.stdout !== 'string' || e.stdout.trim() === '') {
    fail(`npm audit could not be run via ${inv.via} (${e?.code ?? 'exit ' + (e?.status ?? '?')}): ${String(e?.stderr ?? e?.message ?? '').trim().slice(0, 400)}`);
  }
  raw = e.stdout;
}

const parsed = parseAuditOutput(raw);
if ('error' in parsed) fail(`${parsed.error} (registry unreachable?)`);

const { problems, seen, notes } = evaluateAudit(parsed.report, ALLOW, new Date().toISOString().slice(0, 10));
console.log(`npm audit --omit=dev (via ${inv.via}): ${JSON.stringify(parsed.report.metadata?.vulnerabilities ?? {})}`);
for (const n of notes) console.log(`note: ${n}`);
if (problems.length) {
  console.error(`security:audit FAILED:\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(`security:audit OK — only allowlisted advisories present (${[...seen].join(', ') || 'none'}).`);
