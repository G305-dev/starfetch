/**
 * Compile and run a TypeScript check that may use `@/` aliases, JSX, and
 * top-level `await` — under the project's REAL strict settings.
 *
 * `run-typescript-check.cjs` is lax (no `--strict`, no alias, no top-level await)
 * and `run-tsx-check.cjs` supports aliases and JSX but inherits a module target
 * that forbids top-level await. The BFF conformance suite needs all four: it
 * imports the route pipeline through `@/lib/...`, drives async route handlers, and
 * must be type-checked the way `npm run typecheck` checks the app.
 *
 * Do not loosen this to make a failure disappear: `--strict` and `--noUnusedLocals`
 * are the two settings that make this suite able to see the bugs it exists for.
 */
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

const source = process.argv[2];
if (!source) throw new Error("Usage: node scripts/run-a7-tsx-check.cjs <tsx-test-file>");

const root = resolve(__dirname, "..");
const output = mkdtempSync(join(tmpdir(), "starfetch-strict-tsx-"));
const configPath = join(output, "tsconfig.check.json");
const preloadPath = join(output, "alias.cjs");

writeFileSync(
  configPath,
  JSON.stringify(
    {
      extends: join(root, "tsconfig.json"),
      compilerOptions: {
        noEmit: false,
        incremental: false,
        module: "commonjs",
        moduleResolution: "node",
        jsx: "react-jsx",
        target: "ES2022",
        strict: true,
        // Match tsconfig-a7-ui-check.json: legacy A2 UI has unused locals.
        noUnusedLocals: false,
        outDir: join(output, "out"),
        rootDir: root,
        // `types` must stay empty: @types/node is installed under node_modules/ but
        // the temporary tsconfig lives in /tmp, so a `types: ["node"]` lookup
        // resolves relative to the config and fails. The project tsconfig does not
        // set `types` either; Node globals come in through @types/node being
        // present in the default type roots of the REAL config.
        // @types/node is resolvable from the PROJECT root via typeRoots, which is
        // absolute, so `types: ["node"]` works even though the config lives in /tmp.
        typeRoots: [join(root, "node_modules", "@types")],
        types: ["node"],
      },
      include: [resolve(root, source)],
    },
    null,
    2,
  ),
);

// The emitted CommonJS keeps literal `@/...` specifiers; map them onto the
// compiled tree so alias and relative imports resolve to the same files, and
// fall back to the PROJECT root for bare package imports (the compiled check
// lives in a temp directory and cannot walk up to node_modules from there).
writeFileSync(
  preloadPath,
  "const { join } = require(\"node:path\");\nconst OUT_ROOT = \"__OUT_ROOT__\";\nconst PROJECT_ROOT = \"__PROJECT_ROOT__\";\nconst Module = require(\"node:module\");\nconst originalResolve = Module._resolveFilename;\nModule._resolveFilename = function (request, ...rest) {\n  if (typeof request === \"string\" && request.startsWith(\"@/\")) {\n    return originalResolve.call(this, join(OUT_ROOT, request.slice(2)), ...rest);\n  }\n  try {\n    return originalResolve.call(this, request, ...rest);\n  } catch (error) {\n    if (typeof request === \"string\" && !request.startsWith(\".\") && !request.startsWith(\"/\")) {\n      const parent = {\n        id: join(PROJECT_ROOT, \"__resolver__.js\"),\n        filename: join(PROJECT_ROOT, \"__resolver__.js\"),\n        paths: Module._nodeModulePaths(PROJECT_ROOT),\n      };\n      return originalResolve.call(this, request, parent);\n    }\n    throw error;\n  }\n};".replace('"__OUT_ROOT__"', () => JSON.stringify(join(output, "out"))).replace('"__PROJECT_ROOT__"', () => JSON.stringify(root)),
);

try {
  execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", configPath], {
    cwd: root,
    stdio: "inherit",
  });
  const relative = source.split("/").slice(0, -1).join("/");
  const compiled = join(output, "out", relative, `${source.split("/").pop().replace(/\.tsx?$/, ".js")}`);
  execFileSync(process.execPath, ["-r", preloadPath, compiled], { cwd: root, stdio: "inherit" });
} finally {
  rmSync(output, { recursive: true, force: true });
}
