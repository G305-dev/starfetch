// Self-test for the audit gate helpers: node --test scripts/security/audit-gate-lib.test.mjs (npm run security:audit:selftest)
// The Windows cases run on any OS: the platform, node path, environment and file system are MOCKED. They prove the
// resolution logic, not that a real Windows host behaves the same — that is checked by running the gate on Windows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAudit, parseAuditOutput, resolveNpmInvocation } from './audit-gate-lib.mjs';

const ARGS = ['audit', '--omit=dev', '--json'];
const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const WIN_CLI = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
const NIX_NODE = '/usr/local/bin/node';
const NIX_CLI = '/usr/local/lib/node_modules/npm/bin/npm-cli.js';
const fsWith = (...files) => (p) => files.includes(p);

test('[mocked win32] npm run sets npm_execpath → node.exe + npm-cli.js, no shell, no npm.cmd', () => {
  const r = resolveNpmInvocation({ platform: 'win32', execPath: WIN_NODE, env: { npm_execpath: WIN_CLI }, exists: fsWith(WIN_CLI) }, ARGS);
  assert.deepEqual(r, { file: WIN_NODE, args: [WIN_CLI, ...ARGS], via: 'npm_execpath' });
});

test('[mocked win32] direct `node check-prod-audit.mjs` → npm-cli.js bundled next to node.exe', () => {
  const r = resolveNpmInvocation({ platform: 'win32', execPath: WIN_NODE, env: {}, exists: fsWith(WIN_CLI) }, ARGS);
  assert.deepEqual(r, { file: WIN_NODE, args: [WIN_CLI, ...ARGS], via: 'bundled-npm' });
});

test('[mocked win32] npm_execpath of another package manager is ignored', () => {
  const pnpm = 'C:\\Users\\d\\AppData\\Roaming\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs';
  const r = resolveNpmInvocation({ platform: 'win32', execPath: WIN_NODE, env: { npm_execpath: pnpm }, exists: fsWith(pnpm, WIN_CLI) }, ARGS);
  assert.equal(r.via, 'bundled-npm');
});

test('[mocked win32] nothing found → error (fail closed), never npm.cmd or a shell', () => {
  const r = resolveNpmInvocation({ platform: 'win32', execPath: WIN_NODE, env: {}, exists: () => false }, ARGS);
  assert.ok('error' in r && /npm-cli\.js/.test(r.error));
});

test('[mocked win32] SF_NPM_CLI_JS override must exist and be npm-cli.js', () => {
  const custom = 'D:\\tools\\npm\\bin\\npm-cli.js';
  assert.deepEqual(resolveNpmInvocation({ platform: 'win32', execPath: WIN_NODE, env: { SF_NPM_CLI_JS: custom }, exists: fsWith(custom) }, ARGS), {
    file: WIN_NODE,
    args: [custom, ...ARGS],
    via: 'SF_NPM_CLI_JS',
  });
  assert.ok('error' in resolveNpmInvocation({ platform: 'win32', execPath: WIN_NODE, env: { SF_NPM_CLI_JS: 'D:\\evil.cmd' }, exists: () => true }, ARGS));
  assert.ok('error' in resolveNpmInvocation({ platform: 'win32', execPath: WIN_NODE, env: { SF_NPM_CLI_JS: custom }, exists: () => false }, ARGS));
});

test('[mocked posix] npm_execpath, bundled lib layout, then PATH', () => {
  assert.equal(resolveNpmInvocation({ platform: 'linux', execPath: NIX_NODE, env: { npm_execpath: NIX_CLI }, exists: fsWith(NIX_CLI) }, ARGS).via, 'npm_execpath');
  assert.deepEqual(resolveNpmInvocation({ platform: 'darwin', execPath: NIX_NODE, env: {}, exists: fsWith(NIX_CLI) }, ARGS), {
    file: NIX_NODE,
    args: [NIX_CLI, ...ARGS],
    via: 'bundled-npm',
  });
  assert.deepEqual(resolveNpmInvocation({ platform: 'linux', execPath: NIX_NODE, env: {}, exists: () => false }, ARGS), { file: 'npm', args: ARGS, via: 'PATH' });
});

test('[real host] the resolver finds an npm for this machine', () => {
  const r = resolveNpmInvocation({ platform: process.platform, execPath: process.execPath, env: process.env }, ARGS);
  assert.ok(!('error' in r), JSON.stringify(r));
});

test('parse: empty, non-JSON, error object and missing section all fail closed', () => {
  assert.ok('error' in parseAuditOutput(undefined));
  assert.ok('error' in parseAuditOutput(''));
  assert.ok('error' in parseAuditOutput('npm WARN something\n{'));
  assert.ok('error' in parseAuditOutput('[]'));
  assert.ok('error' in parseAuditOutput(JSON.stringify({ error: { code: 'ENOTFOUND' } })));
  assert.ok('error' in parseAuditOutput(JSON.stringify({ metadata: {} })));
  assert.ok('report' in parseAuditOutput(JSON.stringify({ vulnerabilities: {} })));
});

const ALLOW = { 'GHSA-36xv-jgw5-4q75': { maxSeverity: 'moderate', packages: ['@nestjs/core', '@nestjs/platform-express'], reviewBy: '2027-03-31' } };
const adv = (sev, id = 'GHSA-36xv-jgw5-4q75') => ({ source: 1, url: `https://github.com/advisories/${id}`, severity: sev, title: 't' });
const rep = (vulns) => ({ vulnerabilities: vulns });

test('allowlist: the approved advisory at moderate passes; transitive via allowlisted package passes', () => {
  const r = evaluateAudit(rep({ '@nestjs/core': { severity: 'moderate', via: [adv('moderate')] }, '@nestjs/platform-express': { severity: 'moderate', via: ['@nestjs/core'] } }), ALLOW, '2026-10-22');
  assert.deepEqual(r.problems, []);
  assert.ok(r.seen.has('GHSA-36xv-jgw5-4q75'));
});

test('allowlist: severity above approval, unknown advisory, out-of-scope package, expired review, foreign transitive all fail', () => {
  const p = (v, today = '2026-10-22') => evaluateAudit(rep(v), ALLOW, today).problems;
  assert.match(p({ '@nestjs/core': { severity: 'high', via: [adv('high')] } }).join(), /exceeds the approved moderate/);
  assert.match(p({ '@nestjs/core': { severity: 'low', via: [adv('low', 'GHSA-aaaa-bbbb-cccc')] } }).join(), /is not allowlisted/);
  assert.match(p({ lodash: { severity: 'moderate', via: [adv('moderate')] } }).join(), /outside the allowlist/);
  assert.match(p({ '@nestjs/core': { severity: 'moderate', via: [adv('moderate')] } }, '2027-04-01').join(), /review date 2027-03-31 has passed/);
  assert.match(p({ '@nestjs/core': { severity: 'moderate', via: ['left-pad'] } }).join(), /transitive finding via left-pad/);
  assert.match(p({ '@nestjs/core': { severity: 'moderate', via: [] } }).join(), /without an advisory/);
});
