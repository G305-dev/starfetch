/**
 * Type-check + run a single TypeScript test file under the project's REAL strict
 * settings.
 *
 * Why this exists next to `run-typescript-check.cjs`: that runner compiles with
 * `tsc <file>` and no `--strict`, so `strictNullChecks` is off. Under those
 * settings TypeScript will not narrow a union on a boolean-literal discriminant
 * (`{ ok: true } | { ok: false; problem: string }`), and the admin integration
 * code uses exactly that idiom — the same idiom that is correct under the
 * project's `tsconfig.json`, which sets `"strict": true`.
 *
 * Without this runner the choice would be between writing looser production code
 * to satisfy a lax test compiler and shipping code that the test compiler cannot
 * check. Both are worse than adding `--strict` here: the suites compiled this way
 * are checked the way `npm run typecheck` checks them, which is the standard that
 * actually blocks a pull request.
 *
 * Do not "fix" a failure here by dropping `--strict`.
 */
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");

const source = process.argv[2];
if (!source) {
  throw new Error("Usage: node scripts/run-strict-typescript-check.cjs <typescript-test-file>");
}

const root = resolve(__dirname, "..");
const sourcePath = resolve(root, source);
const output = mkdtempSync(join(tmpdir(), "starfetch-strict-ts-check-"));
try {
  execFileSync(
    process.execPath,
    [
      join(root, "node_modules", "typescript", "bin", "tsc"),
      sourcePath,
      "--target",
      "ES2022",
      "--module",
      "commonjs",
      "--moduleResolution",
      "node",
      "--esModuleInterop",
      "--skipLibCheck",
      "--strict",
      "--noUnusedLocals",
      "--outDir",
      output,
    ],
    { cwd: root, stdio: "inherit" },
  );
  const relative = source.split("/").slice(0, -1).join("/");
  const compiled = join(output, relative, `${basename(source, ".ts")}.js`);
  execFileSync(process.execPath, [compiled], { cwd: root, stdio: "inherit" });
} finally {
  rmSync(output, { recursive: true, force: true });
}
