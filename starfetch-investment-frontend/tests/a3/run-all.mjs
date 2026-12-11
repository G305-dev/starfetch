/**
 * CROSS-PLATFORM RUNNER FOR THE A3 ROUND 4 BEHAVIOURAL SUITES.
 *
 * Same construction as `tests/a2/run-all.mjs`, for the same reasons it was written that
 * way: the project's OWN `typescript` devDependency (no download at test time), paths
 * derived from THIS FILE rather than `process.cwd()`, and a `mkdtempSync(tmpdir())`
 * build directory so the suite runs on Windows as well as POSIX.
 *
 * WHAT IS DIFFERENT FROM THE A2 RUNNER: this one also compiles and drives the REAL React
 * hook. Item §2 of the brief asks for the actual mutation hook to be tested, not only
 * isolated pure helpers, "demonstrating through request counts that rapid duplicate
 * submissions cannot create concurrent mutations". A pure guard test can prove the
 * reducer is right; only the hook can prove the hook CONSULTS it before awaiting.
 *
 * `react-test-renderer` is already a devDependency of this project (pinned 19.0.0, the
 * same major as `react`), so no dependency is added or upgraded.
 *
 * Usage:
 *   node tests/a3/run-all.mjs            (from anywhere)
 *   npm run test:admin-a3:behavior
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, symlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..", "..");

/** Suites that drive compiled PURE modules through `A2_COMPILED_ROOT`. */
const PURE_SUITES = [
  "a3-quarantine-authority.behavior.mjs",
  "a3-actor.behavior.mjs",
  "a3-submission-guard.behavior.mjs",
  "a3-bank-disclosure.behavior.mjs",
  "a3-operation-surface.behavior.mjs",
  "a3-dialog-scope.behavior.mjs",
  "a3-response-validation.behavior.mjs",
  "a3-actor-directory.behavior.mjs",
];

/**
 * Suites that drive the REAL React hook. They are CommonJS `.cjs` files run by plain
 * `node` against a small build tree, because they `require("react")` at runtime and
 * must resolve it from the project's own `node_modules`.
 */
const HOOK_SUITES = [
  "a3-mutation-hook.behavior.cjs",
  "a3-dialog-cancel.behavior.cjs",
  /*
   * ROUND 8, ITEM 2 — the real `QuarantineSection` over a record with no step-up binding.
   *
   * This is a COMPONENT suite, not a pure-module suite: the defect it guards against
   * (`record.stepUp.RESOLVE` throwing during render) is in the component's render path and
   * cannot be reached through the authority function, which was always null-safe.
   */
  "a3-quarantine-missing-binding.behavior.cjs",
];

const PURE_MODULES = [
  "a3-quarantine-authority.ts",
  "a3-bank-disclosure.ts",
  "a3-intent-ledger.ts",
  "a3-submission-guard.ts",
  "a3-enums.ts",
  "a3-contracts.ts",
  "actor.ts",
  "operations-a3.ts",
  // Round 5 additions. All three are pure: no React, no fetch, no timers.
  "a3-dialog-scope.ts",
  "a3-response-validation.ts",
  "a3-actor-directory.ts",
];

const tsc = join(ROOT, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tsc)) {
  console.error("typescript is not installed. Run `npm ci` first — this runner does not download tools.");
  process.exit(1);
}
if (!existsSync(join(ROOT, "node_modules", "react-test-renderer"))) {
  console.error("react-test-renderer is not installed. Run `npm ci` first — this runner adds no dependencies.");
  process.exit(1);
}

const outDir = mkdtempSync(join(tmpdir(), "starfetch-a3-behavior-"));
let failed = 0;
const results = [];

function fail(message) {
  rmSync(outDir, { recursive: true, force: true });
  console.error(message);
  process.exit(1);
}

function compile(inputs, out) {
  execFileSync(
    process.execPath,
    [
      tsc,
      ...inputs,
      "--target", "ES2022",
      "--module", "commonjs",
      "--moduleResolution", "node",
      "--esModuleInterop",
      "--skipLibCheck",
      "--strict",
      // The hook imports `@/lib/...`; the build tree reproduces that alias so the hook
      // compiles EXACTLY as the app compiles it, not against a rewritten copy.
      "--baseUrl", ".profile-placeholder",
      "--outDir", out,
    ],
    { cwd: ROOT, stdio: "pipe" },
  );
}

// ── 1. Compile the pure modules ────────────────────────────────────────────
const pureDir = join(outDir, "pure");
mkdirSync(pureDir, { recursive: true });
try {
  compile(
    PURE_MODULES.filter((m) => existsSync(join(ROOT, "lib", "admin-api", m))).map((m) => join(ROOT, "lib", "admin-api", m)),
    pureDir,
  );
} catch (error) {
  fail("Failed to compile the pure modules under test:\n" + String(error.stdout ?? error));
}
const pureRoot = existsSync(join(pureDir, "lib", "admin-api")) ? join(pureDir, "lib", "admin-api") : pureDir;

// ── 2. Compile the hook and its dependencies into a resolvable tree ────────
//
// The hook lives in `components/admin/a3/` and imports `@/lib/admin-api/...`. We compile
// it with its REAL import paths so the test exercises the shipped source. `paths` is
// supplied via a generated tsconfig because `tsc` does not accept it on the CLI.
const hookOut = join(outDir, "hook");
mkdirSync(hookOut, { recursive: true });
const hookTsconfig = join(outDir, "tsconfig.hook.json");
writeFileSync(
  hookTsconfig,
  JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "commonjs",
        moduleResolution: "node",
        esModuleInterop: true,
        skipLibCheck: true,
        strict: true,
        jsx: "react-jsx",
        baseUrl: ROOT,
        paths: { "@/*": ["./*"] },
        outDir: hookOut,
        rootDir: ROOT,
        /*
         * The dialog imports further than the hook does — through `a3-client` into
         * `signing.ts`, which is server-side code and needs Node's types. Without this the
         * tree fails to compile for reasons that have nothing to do with the code under
         * test, and the SUITE IS SKIPPED — a skip that reads like a pass in a summary line
         * is exactly what this project refuses to ship.
         */
        types: ["node"],
        /*
         * `typeRoots` is required because this tsconfig is generated in a TEMPORARY
         * directory: TypeScript resolves `@types` relative to the config file, so from
         * /tmp it finds none. Pointing at the project's own types keeps the build honest
         * (it uses the same type definitions the app does) without copying anything.
         */
        typeRoots: [join(ROOT, "node_modules", "@types")],
      },
      include: [
        join(ROOT, "components", "admin", "a3", "useA3.ts").replace(/\\/g, "/"),
        /*
         * THE STEP-UP DIALOG ITSELF (Round 5, item 1).
         *
         * The brief requires the cancellation sequence to be proven "through the actual
         * dialog", so the real `A3StepUpDialog` is compiled with its real imports and
         * mounted under `react-test-renderer`. Tests may not stub the component under
         * test — a stubbed dialog would prove only that the stub cancels.
         */
        join(ROOT, "components", "admin", "a3", "A3StepUpDialog.tsx").replace(/\\/g, "/"),
        /*
         * THE QUARANTINE SECTION ITSELF (Round 8, item 2).
         *
         * The defect is `record.stepUp.RESOLVE` throwing DURING RENDER, which no pure module
         * can exhibit: `quarantineAuthority` was always null-safe. Only the real component
         * can be shown to fail, so the shipped `QuarantineSection` is compiled with its real
         * imports and mounted — not a stand-in.
         */
        join(ROOT, "components", "admin", "a3", "QuarantineSection.tsx").replace(/\\/g, "/"),
      ],
    },
    null,
    2,
  ),
);

let hookCompiled = true;
try {
  execFileSync(process.execPath, [tsc, "-p", hookTsconfig], { cwd: ROOT, stdio: "pipe" });
} catch (error) {
  hookCompiled = false;
  console.log("── hook suite cannot run: the hook did not compile standalone ──");
  console.log(String(error.stdout ?? error).slice(0, 4000));
}

// `react` and `react-test-renderer` resolve from the project's node_modules. The build
// tree is outside the project, so a single symlink makes Node's resolver find them
// without copying or hoisting anything.
if (hookCompiled) {
  const nm = join(hookOut, "node_modules");
  if (!existsSync(nm)) {
    try {
      symlinkSync(join(ROOT, "node_modules"), nm, "dir");
    } catch (error) {
      console.log("  (could not symlink node_modules: " + String(error) + ")");
    }
  }
}

// ── 3. Run the pure suites ────────────────────────────────────────────────
for (const name of PURE_SUITES) {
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
      env: { ...process.env, A2_COMPILED_ROOT: pureRoot },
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

// ── 4. Run the real-hook suite ────────────────────────────────────────────
for (const name of HOOK_SUITES) {
  const file = join(here, name);
  if (!existsSync(file)) {
    console.log(`\n── ${name} ── SKIPPED (file absent)`);
    results.push([name, "SKIPPED", 0, 0]);
    failed += 1;
    continue;
  }
  if (!hookCompiled) {
    console.log(`\n── ${name} ── SKIPPED (hook did not compile)`);
    results.push([name, "SKIPPED", 0, 0]);
    failed += 1;
    continue;
  }
  console.log(`\n── ${name} ${"─".repeat(Math.max(0, 52 - name.length))}`);
  try {
    const out = execFileSync(process.execPath, [file], {
      cwd: ROOT,
      encoding: "utf8",
      /*
       * ── NODE_ENV MUST BE `test` FOR THE HOOK SUITES ─────────────────────────
       *
       * `react-test-renderer`'s `act()` is the thing that flushes effects, and React
       * refuses it outright in a production build:
       *
       *     act(...) is not supported in production builds of React.
       *
       * `run.sh` exports `NODE_ENV=production`, because the app it builds and serves must
       * be the production build the screenshots are taken from. That variable is correct
       * for the SERVER and poison for the TESTS, and nothing in the test files said so —
       * so `node tests/a3/run-all.mjs` passed on a developer's shell and failed inside the
       * packaged harness, where the exported value was inherited.
       *
       * Every hook suite (this one and the two that predate it) rendered an empty tree and
       * reported the component as broken. The fix belongs here, at the point where the
       * child is spawned, so no test has to remember it and no caller can forget it.
       */
      env: { ...process.env, NODE_ENV: "test", A3_HOOK_ROOT: hookOut },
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
  console.log(`${status.padEnd(8)} ${name.padEnd(34)} ${p}/${t}`);
  pass += p;
  total += t;
}
console.log("─".repeat(58));
console.log(`${pass}/${total} assertions passed across ${results.length} suites`);
console.log(failed === 0 ? "ALL A3 ROUND 4 SUITES PASSED" : `${failed} SUITE(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
