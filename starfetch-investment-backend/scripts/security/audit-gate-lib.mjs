// Pure helpers for the production dependency audit gate (check-prod-audit.mjs). No side effects on import, so the
// cross-platform npm resolution and the allowlist evaluation can be unit-tested with a mocked platform and environment
// (node --test scripts/security/audit-gate-lib.test.mjs, or: npm run security:audit:selftest).
import { existsSync } from 'node:fs';
import path from 'node:path';

export const RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const NPM_CLI = /^npm-cli\.c?js$/i;

/**
 * How to run `npm <args>` without a shell, on every platform.
 *
 * On Windows `npm` is `npm.cmd`, a batch file: execFile('npm') fails with ENOENT, and Node >= 18.20.2 / 20.12.2 refuses
 * to spawn a .cmd/.bat without `shell: true` (EINVAL, CVE-2024-27980). Running the npm CLI's JavaScript entry point with
 * the current Node binary works identically on Windows, Linux and macOS and needs no shell.
 *
 * Order (first match wins):
 *  1. SF_NPM_CLI_JS — explicit path to npm-cli.js (operator override; must exist and be named npm-cli.js).
 *  2. npm_execpath — set by `npm run …` to npm-cli.js (ignored when it points to another package manager).
 *  3. The npm that ships next to the running node: <nodeDir>/node_modules/npm/bin/npm-cli.js (Windows layout) or
 *     <nodeDir>/../lib/node_modules/npm/bin/npm-cli.js (POSIX layout).
 *  4. POSIX only: the `npm` executable on PATH (no shell).
 *  5. Windows: no safe invocation found → { error } (the caller fails closed; no shell fallback).
 *
 * @param {{ platform: string, execPath: string, env: Record<string, string | undefined>, exists?: (p: string) => boolean }} o
 * @param {string[]} args
 * @returns {{ file: string, args: string[], via: string } | { error: string }}
 */
export function resolveNpmInvocation(o, args) {
  const exists = o.exists ?? existsSync;
  const p = o.platform === 'win32' ? path.win32 : path.posix;
  const isCli = (f) => typeof f === 'string' && f.trim() !== '' && NPM_CLI.test(p.basename(f)) && exists(f);

  const override = o.env.SF_NPM_CLI_JS?.trim();
  if (override) {
    if (!isCli(override)) return { error: `SF_NPM_CLI_JS=${override} is not an existing npm-cli.js` };
    return { file: o.execPath, args: [override, ...args], via: 'SF_NPM_CLI_JS' };
  }
  const fromNpmRun = o.env.npm_execpath?.trim();
  if (isCli(fromNpmRun)) return { file: o.execPath, args: [fromNpmRun, ...args], via: 'npm_execpath' };

  const nodeDir = p.dirname(o.execPath);
  const bundled =
    o.platform === 'win32'
      ? [p.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
      : [p.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), p.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const c of bundled) if (isCli(c)) return { file: o.execPath, args: [c, ...args], via: 'bundled-npm' };

  if (o.platform !== 'win32') return { file: 'npm', args: [...args], via: 'PATH' };
  return {
    error:
      'could not locate npm-cli.js next to node.exe and npm_execpath is not set. Run the gate through `npm run security:audit`, ' +
      'or set SF_NPM_CLI_JS to the full path of npm\\bin\\npm-cli.js. (npm.cmd is not spawned through a shell.)',
  };
}

/**
 * Parses the captured `npm audit --json` stdout. Never throws.
 * @returns {{ report: any } | { error: string }}
 */
export function parseAuditOutput(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return { error: 'npm audit produced no output' };
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    return { error: 'npm audit output could not be parsed as JSON' };
  }
  if (!report || typeof report !== 'object' || Array.isArray(report)) return { error: 'npm audit output is not a JSON object' };
  if (report.error) return { error: `npm audit error: ${JSON.stringify(report.error)}` };
  if (!report.vulnerabilities || typeof report.vulnerabilities !== 'object') return { error: 'npm audit output has no vulnerabilities section' };
  return { report };
}

/**
 * Applies the allowlist. Every finding must be an allowlisted advisory, at or below its approved severity, inside its
 * approved package scope and before its review date; transitive entries may only point at allowlisted packages.
 * @returns {{ problems: string[], seen: Set<string>, notes: string[] }}
 */
export function evaluateAudit(report, allow, today) {
  const allowPkgs = new Set(Object.values(allow).flatMap((r) => r.packages));
  const problems = [];
  const seen = new Set();
  for (const [pkg, v] of Object.entries(report.vulnerabilities)) {
    const via = Array.isArray(v?.via) ? v.via : [];
    const direct = via.filter((x) => x && typeof x === 'object');
    const transitive = via.filter((x) => typeof x === 'string');
    if (!allowPkgs.has(pkg)) problems.push(`${pkg}: ${v?.severity} finding in a package outside the allowlist (via ${via.map((x) => (typeof x === 'string' ? x : x?.url)).join(', ')})`);
    for (const adv of direct) {
      const id = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/.exec(adv.url ?? '')?.[0] ?? `source:${adv.source}`;
      const rule = allow[id];
      seen.add(id);
      if (!rule) problems.push(`${pkg}: ${id} (${adv.severity}) ${adv.title ?? ''} is not allowlisted`);
      else if ((RANK[adv.severity] ?? 99) > RANK[rule.maxSeverity]) problems.push(`${pkg}: ${id} severity ${adv.severity} exceeds the approved ${rule.maxSeverity}`);
      else if (!rule.packages.includes(pkg)) problems.push(`${pkg}: ${id} appears in a package outside the approved scope`);
      else if (today > rule.reviewBy) problems.push(`${id}: allowlist review date ${rule.reviewBy} has passed — re-approve or fix`);
    }
    for (const name of transitive) if (!allowPkgs.has(name)) problems.push(`${pkg}: transitive finding via ${name} outside the allowlist`);
    if (!via.length) problems.push(`${pkg}: audit entry without an advisory`);
  }
  const notes = Object.keys(allow)
    .filter((id) => !seen.has(id))
    .map((id) => `allowlisted ${id} no longer reported — remove it from the allowlist`);
  return { problems, seen, notes };
}
