/**
 * CROSS-PLATFORM RUNNER FOR THE A2 BEHAVIOURAL SUITES.
 *
 * Round 2's version had three defects the reviewer correctly identified:
 *
 *   1. THE TESTS HARDCODED `/tmp/a2v.mjs` AND `/tmp/a2e.mjs`. `/tmp` does not exist
 *      on Windows, so the suites could not run there at all.
 *   2. The tests shelled out to `npx --yes esbuild`, which DOWNLOADS A TOOL AT TEST
 *      TIME. A run that depends on a network fetch is not reproducible: it can pass
 *      on one machine and fail on another with no code change, and it pulls an
 *      unpinned binary into a security-sensitive build.
 *   3. It set `cwd` to `tests/a2` while the suites used project-root-relative paths,
 *      so they only worked when invoked from one particular place.
 *
 * This runner uses the project's OWN `typescript` devDependency (already present and
 * locked) and `mkdtempSync(tmpdir())` — the same pattern the repository's existing
 * `scripts/run-typescript-check.cjs` uses. No new dependency, no download, and it
 * works from ANY working directory because every path is resolved against the project
 * root derived from this file's location.
 *
 * Usage:
 *   node tests/a2/run-all.mjs          (from anywhere)
 *   npm run test:admin-a2:behavior
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// The project root, derived from THIS FILE, never from process.cwd().
const ROOT = resolve(here, "..", "..");

const SUITES = [
  "validate.behavior.mjs",
  "errors.behavior.mjs",
  "validation.behavior.mjs",
  "idempotency.behavior.mjs",
  "intent-adapter.behavior.mjs",
  "intent-ledger.behavior.mjs",
  "uncertainty-reconcile.behavior.mjs",
  "mutation-results.behavior.mjs",
  "cancel-uncertainty.behavior.mjs",
  "race-protection.behavior.mjs",
  "mutation-settlement.behavior.mjs",
  "reservation-lifecycle.behavior.mjs",
  "capability-gating.behavior.mjs",
  "a3-intent-ledger.behavior.mjs",
  "a3-race.behavior.mjs",
  "a3-session-groups.behavior.mjs",
];

const MODULES = ["a2-validate.ts", "a2-errors.ts", "a2-idempotency.ts", "a2-race.ts", "a2-intent-adapter.ts", "a2-mutation-results.ts", "a2-enums.ts", "a2-uncertainty.ts", "a3-intent-ledger.ts", "a3-race.ts", "session-groups.ts", "step-up-registry.ts"];

const tsc = join(ROOT, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tsc)) {
  console.error("typescript is not installed. Run `npm ci` first — this runner does not download tools.");
  process.exit(1);
}

// One temporary directory for the whole run. On Windows `tmpdir()` is %TEMP%; on
// macOS and Linux it is the usual place. Never a hardcoded path.
const outDir = mkdtempSync(join(tmpdir(), "starfetch-a2-behavior-"));

let failed = 0;
const results = [];

function fail(message) {
  rmSync(outDir, { recursive: true, force: true });
  console.error(message);
  process.exit(1);
}

try {
  execFileSync(
    process.execPath,
    [
      tsc,
      ...MODULES.filter((m) => existsSync(join(ROOT, "lib", "admin-api", m))).map((m) =>
        join(ROOT, "lib", "admin-api", m),
      ),
      "--target", "ES2022",
      "--module", "commonjs",
      "--moduleResolution", "node",
      "--esModuleInterop",
      "--skipLibCheck",
      "--outDir", outDir,
    ],
    { cwd: ROOT, stdio: "pipe" },
  );
} catch (error) {
  fail("Failed to compile the modules under test:\n" + String(error.stdout ?? error));
}

// tsc's `outDir` output for a set of files given by absolute path is FLAT — it does
// not reproduce the `lib/admin-api` nesting, because the common root of the inputs is
// that directory itself. Assuming the nesting is how this broke the first time.
const moduleRoot = existsSync(join(outDir, "lib", "admin-api"))
  ? join(outDir, "lib", "admin-api")
  : outDir;

for (const name of SUITES) {
  const file = join(here, name);
  if (!existsSync(file)) {
    console.log(`\n── ${name} ── SKIPPED (file absent)`);
    results.push([name, "SKIPPED", 0, 0]);
    failed += 1;
    continue;
  }
  console.log(`\n── ${name} ${"─".repeat(Math.max(0, 52 - name.length))}`);
  try {
    const out = execFileSync(process.execPath, [file], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, A2_COMPILED_ROOT: moduleRoot },
    });
    process.stdout.write(out);
    const m = out.match(/(\d+)\/(\d+) passed/);
    results.push([name, "PASS", m ? Number(m[1]) : 0, m ? Number(m[2]) : 0]);
  } catch (error) {
    process.stdout.write(String(error.stdout ?? ""));
    process.stderr.write(String(error.stderr ?? ""));
    results.push([name, "FAIL", 0, 0]);
    failed += 1;
  }
}

rmSync(outDir, { recursive: true, force: true });

console.log("\n" + "─".repeat(58));
let pass = 0;
let total = 0;
for (const [name, status, p, t] of results) {
  console.log(`${status.padEnd(8)} ${name.padEnd(32)} ${p}/${t}`);
  pass += p;
  total += t;
}
console.log("─".repeat(58));
console.log(`${pass}/${total} assertions passed across ${results.length} suites`);
console.log(failed === 0 ? "ALL SUITES PASSED" : `${failed} SUITE(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
