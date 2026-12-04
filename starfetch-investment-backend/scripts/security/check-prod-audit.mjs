// CI gate (A2-13): production dependency audit with an explicit, expiring allowlist.
// Run from the backend directory: node scripts/security/check-prod-audit.mjs   (or: npm run security:audit)
//
// Fails (exit 1) when `npm audit --omit=dev` reports ANY advisory that is not allowlisted below, when an allowlisted
// advisory exceeds its approved severity, when an allowlist entry has passed its review date, or when the audit
// cannot be run or parsed (fail closed). Dev-only findings are out of scope for this gate (they never ship).
// The allowlist is a security decision: change it only with a recorded approval (see DEPENDENCY_SECURITY_REMEDIATION.md).
import { execFileSync } from 'node:child_process';

const ALLOW = {
  // @nestjs/core <= 11.1.17: SSE message.type/id newline injection (SseStream). The app has no @Sse endpoint (guarded by
  // src/common/security/dependency-security.spec.ts). Fix requires NestJS 11 (major) — out of scope for A2.
  'GHSA-36xv-jgw5-4q75': { maxSeverity: 'moderate', packages: ['@nestjs/core', '@nestjs/platform-express'], reviewBy: '2027-03-31' },
};
const RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

let raw;
try {
  raw = execFileSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
} catch (e) {
  raw = e.stdout; // npm audit exits 1 when it finds anything; the JSON is still on stdout
}
let report;
try {
  report = JSON.parse(raw);
} catch {
  console.error('security:audit FAILED — npm audit output could not be parsed (registry unreachable?). Failing closed.');
  process.exit(1);
}
if (report.error || !report.vulnerabilities) {
  console.error(`security:audit FAILED — npm audit error: ${JSON.stringify(report.error ?? 'no vulnerabilities section')}`);
  process.exit(1);
}

const ALLOW_PKGS = new Set(Object.values(ALLOW).flatMap((r) => r.packages));
const problems = [];
const seen = new Set();
const today = new Date().toISOString().slice(0, 10);
for (const [pkg, v] of Object.entries(report.vulnerabilities)) {
  const direct = v.via.filter((x) => typeof x === 'object');
  const transitive = v.via.filter((x) => typeof x === 'string');
  if (!ALLOW_PKGS.has(pkg)) problems.push(`${pkg}: ${v.severity} finding in a package outside the allowlist (via ${v.via.map((x) => (typeof x === 'string' ? x : x.url)).join(', ')})`);
  for (const adv of direct) {
    const id = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/.exec(adv.url ?? '')?.[0] ?? `source:${adv.source}`;
    const rule = ALLOW[id];
    seen.add(id);
    if (!rule) problems.push(`${pkg}: ${id} (${adv.severity}) ${adv.title ?? ''} is not allowlisted`);
    else if ((RANK[adv.severity] ?? 99) > RANK[rule.maxSeverity]) problems.push(`${pkg}: ${id} severity ${adv.severity} exceeds the approved ${rule.maxSeverity}`);
    else if (!rule.packages.includes(pkg)) problems.push(`${pkg}: ${id} appears in a package outside the approved scope`);
    else if (today > rule.reviewBy) problems.push(`${id}: allowlist review date ${rule.reviewBy} has passed — re-approve or fix`);
  }
  // Transitive entries (via = package names) must point only at other allowlisted findings.
  for (const name of transitive) if (!ALLOW_PKGS.has(name)) problems.push(`${pkg}: transitive finding via ${name} outside the allowlist`);
  if (!v.via.length) problems.push(`${pkg}: audit entry without an advisory`);
}

const counts = report.metadata?.vulnerabilities ?? {};
console.log(`npm audit --omit=dev: ${JSON.stringify(counts)}`);
for (const id of Object.keys(ALLOW)) if (!seen.has(id)) console.log(`note: allowlisted ${id} no longer reported — remove it from the allowlist`);
if (problems.length) {
  console.error(`security:audit FAILED:\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(`security:audit OK — only allowlisted advisories present (${[...seen].join(', ') || 'none'}).`);
