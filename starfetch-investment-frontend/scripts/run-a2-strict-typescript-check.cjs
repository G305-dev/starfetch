/**
 * Type-check + run one A2 test file under the project's REAL strict settings,
 * WITH the `@/*` path alias resolved.
 *
 * WHY THIS EXISTS NEXT TO `run-strict-typescript-check.cjs`
 * --------------------------------------------------------
 * The existing runner compiles a single file with `tsc <file> --strict`. That
 * works for the A1 suites because none of them import a module that uses the
 * `@/` alias. An A2 suite must import the body allow-list, whose module imports
 * the shared BFF pipeline (for `fail`/`NO_STORE`), and THAT module imports
 * `@/lib/admin/host-policy`. Without the alias mapping, `tsc` reports
 *
 *     Cannot find module '@/lib/admin/host-policy'
 *
 * and the suite cannot be type-checked at all.
 *
 * There were three ways to fix that, and two of them are wrong:
 *   - drop the import from the module under test, i.e. reshape production code to
 *     suit a test compiler — no;
 *   - give the A2 suite its own lax runner without `--strict` — no, that is
 *     exactly the trap the existing runner's header warns about;
 *   - give the A2 suite the same strictness AND the same path mapping the real
 *     build uses. This file.
 *
 * The temp tsconfig `extends` the project's own, so `strict`, `noUnusedLocals`
 * and every other setting come from `tsconfig.json` rather than being restated
 * here and drifting. Only `files` and `paths` are overridden.
 */
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");

const source = process.argv[2];
if (!source) {
  throw new Error("Usage: node scripts/run-a2-strict-typescript-check.cjs <typescript-test-file>");
}

const root = resolve(__dirname, "..");
const target = resolve(root, source);

/**
 * The EMITTED files must live under the project, not in the OS temp directory.
 * Module resolution for a Node process walks up from the requiring file, so a
 * script emitted to /tmp cannot `require("next/server")` and every suite fails
 * with MODULE_NOT_FOUND for a reason that has nothing to do with the test.
 * Emitting into the project's own (ignored) node_modules keeps resolution real.
 */
const outDir = join(root, "node_modules", ".cache", `a2-check-${process.pid}-${Date.now()}`);
const workDir = outDir;
mkdirSync(outDir, { recursive: true });

/**
 * A tsconfig in the PROJECT ROOT directory would be picked up by the build, so
 * the temp config lives outside it and points back with absolute paths. `baseUrl`
 * is the project root so `@/x` resolves to `<root>/x`, exactly as Next does.
 */
const configPath = join(outDir, "tsconfig.a2.json");
writeFileSync(
  configPath,
  JSON.stringify(
    {
      extends: join(root, "tsconfig.json"),
      compilerOptions: {
        baseUrl: root,
        paths: { "@/*": ["./*"] },
        module: "commonjs",
        moduleResolution: "node",
        esModuleInterop: true,
        noEmit: false,
        outDir,
        incremental: false,
        // `tsconfig.json` sets `noEmit: true` for the Next build; a runnable check
        // must emit, so this overrides it explicitly.
        noEmit: false,
        // `@types/node` is present in the project (`node_modules/@types/node`) but the
        // project's own tsconfig does not list it, because the Next build supplies
        // its own globals. A Node-run test file DOES need it, so it is requested by
        // name here — the one place where the test compile legitimately differs
        // from the app compile.
        types: ["node"],
      },
      files: [target],
      include: [],
    },
    null,
    2,
  ),
);

/**
 * RUNTIME alias resolution.
 *
 * `paths` in tsconfig is a COMPILE-TIME mapping; the emitted JavaScript keeps
 * `require("@/lib/admin/host-policy")` verbatim and Node cannot resolve it. This
 * preload re-maps `@/x` to `<project>/x` for the child process only, so the
 * compiled test runs against the same module graph the build uses.
 */
const aliasPath = join(outDir, "alias.cjs");
writeFileSync(
  aliasPath,
  `const Module = require("module");
const path = require("path");
const fs = require("fs");
const root = process.env.A2_PROJECT_ROOT;
const out = process.env.A2_OUT;
const original = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (typeof request === "string" && request.startsWith("@/")) {
    const rel = request.slice(2);
    // The COMPILED copy is what this process can actually execute; the .ts
    // source beside it is not loadable by Node. Fall back to the source tree
    // only so an unresolved import fails with a path that names the real file.
    const compiled = path.join(out, rel);
    request = fs.existsSync(compiled) || fs.existsSync(compiled + ".js") ? compiled : path.join(root, rel);
  }
  return original.call(this, request, ...rest);
};
`,
);

/** Depth-first search for one emitted file. */
function findFile(dir, name) {
  const { readdirSync, statSync } = require("node:fs");
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      const found = findFile(full, name);
      if (found) return found;
    } else if (entry === name) {
      return full;
    }
  }
  return null;
}

const started = Date.now();
try {
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", configPath], {
    stdio: "inherit",
    cwd: root,
  });

  // tsc sets `rootDir` from the common ancestor of the input files, so the emitted
  // test is NOT always at <out>/scripts/<name>.js — when the test is the only root
  // file it lands directly in <out>/. Find it by name instead of assuming a layout.
  const wanted = source.split(/[\\/]/).pop().replace(/\.tsx?$/, ".js");
  const emitted = findFile(outDir, wanted);
  if (!emitted) throw new Error(`The compiled test was not emitted under ${outDir} (looked for ${wanted})`);
  execFileSync(process.execPath, ["--require", aliasPath, emitted], {
    stdio: "inherit",
    cwd: root,
    env: { ...process.env, A2_PROJECT_ROOT: root, A2_OUT: outDir },
  });
  console.log(`\n(${basename(source)}: type-checked under --strict with @/* resolved, then executed — ${Date.now() - started} ms)`);
} finally {
  if (!process.env.KEEP_A2_CHECK_OUT) rmSync(workDir, { recursive: true, force: true });
  else console.log(`Output kept at ${workDir}`);
}
