import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Dependency security floors (2026-12 production audit remediation, A2-13).
 *
 * The patched transitive versions are pinned through `overrides` in package.json. These tests fail if a lockfile
 * regeneration or a dependency bump ever resolves a vulnerable version again, and they guard the one accepted
 * residual advisory (GHSA-36xv-jgw5-4q75, @nestjs/core SSE output injection, fixed only in Nest 11.1.18): it is not
 * reachable while the application declares no Server-Sent Events route.
 */
const FLOORS: Record<string, { min: string; advisories: string }> = {
  multer: { min: '2.5.0', advisories: 'GHSA-xf7r-hgr6-v32p, -v52c-386h-88mc, -5528-5vmv-3xc2, -72gw-mp4g-v24j, -3p4h-7m6x-2hcm, -wc9g-mqfw-jrwm, -qvfw-j98x-7q72, -535w-7cp7-47q4, -q7qp-rjg7-q26m' },
  'body-parser': { min: '1.20.9', advisories: 'GHSA-v422-hmwv-36x6, GHSA-27r3-jxmh-p828' },
  qs: { min: '6.16.1', advisories: 'GHSA-q8mj-m7cp-5q26, -x5fp-wj9c-mxmx, -4mjr-xmp4-gh2g, -6pq8-jhm2-2vcw' },
  express: { min: '4.22.3', advisories: 'aligns express with the patched body-parser/qs ranges' },
  'file-type': { min: '21.3.2', advisories: 'GHSA-5v7r-6r5c-r473, GHSA-j47w-4g3g-c36v' },
  lodash: { min: '4.18.0', advisories: 'GHSA-r5fr-rjxr-66jc, GHSA-xxjr-mmjv-4gpg' },
  'cross-spawn': { min: '7.1.0', advisories: 'GHSA-ghv9-86vm-4v8m' },
};

const ROOT = join(__dirname, '..', '..', '..');

function cmp(a: string, b: string): number {
  const pa = a.split('-')[0].split('.').map(Number);
  const pb = b.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** Every resolved copy of a package in the lockfile (nested copies included). */
function lockVersions(name: string): Array<{ path: string; version: string }> {
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> };
  return Object.entries(lock.packages)
    .filter(([p]) => p === `node_modules/${name}` || p.endsWith(`/node_modules/${name}`))
    .map(([path, v]) => ({ path, version: v.version ?? '0.0.0' }));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.spec.ts') ? [p] : [];
  });
}

describe('dependency security floors (A2-13)', () => {
  it.each(Object.entries(FLOORS))('%s: every locked copy is at or above the patched floor', (name, { min }) => {
    const copies = lockVersions(name);
    expect(copies.length).toBeGreaterThan(0);
    for (const c of copies) expect({ path: c.path, ok: cmp(c.version, min) >= 0, version: c.version }).toEqual({ path: c.path, ok: true, version: c.version });
  });

  it('the installed (node_modules) copies match the floors too', () => {
    for (const [name, { min }] of Object.entries(FLOORS)) {
      const v = (JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version;
      expect([name, cmp(v, min) >= 0]).toEqual([name, true]);
    }
  });

  it('package.json pins each override exactly (reviewable, reproducible)', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { overrides?: Record<string, string> };
    for (const name of Object.keys(FLOORS)) expect([name, /^\d+\.\d+\.\d+$/.test(pkg.overrides?.[name] ?? '')]).toEqual([name, true]);
  });

  it('residual GHSA-36xv-jgw5-4q75 (@nestjs/core SseStream) stays unreachable: no Server-Sent Events route exists', () => {
    const offenders = sourceFiles(join(ROOT, 'src')).filter((f) => /@Sse\s*\(|text\/event-stream/.test(readFileSync(f, 'utf8')));
    // Adding an SSE endpoint requires upgrading @nestjs/core to >= 11.1.18 first (see DEPENDENCY_SECURITY_REMEDIATION.md).
    expect(offenders).toEqual([]);
  });
});
