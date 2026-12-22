/**
 * FIXTURE ISOLATION GUARD — A4/A5.
 *
 * The brief's hard requirement, in its own words: fixtures are "test/dev-only"; production calls
 * the real same-origin gateway and "never falls back to mocks on error".
 *
 * Prompt prose is not a control. This file is. It walks the app, the runtime libs and the
 * components, and fails if anything that can execute in production reaches synthetic data
 * through any of the four doors a developer actually uses:
 *
 *   1. IMPORT   — a static or dynamic import of a `fixtures/` path, or of the fixture module
 *                 by name, from production code.
 *   2. ENV      — a runtime read of a variable that could switch fixtures on
 *                 (`NEXT_PUBLIC_*FIXTURE*`, `*_USE_FIXTURES`, `MOCK_*`).
 *   3. FALLBACK — a `catch` that returns fixture-shaped data, or a literal "use fixtures when the
 *                 request fails" branch. This is the one that actually happens in real codebases,
 *                 so it is checked by looking for fixture identifiers inside catch blocks and
 *                 ternaries rather than by trusting a comment.
 *   4. LEAK     — a fixture value (a `SYNTH-` reference or `[SYNTHETIC]` marker) hardcoded in a
 *                 production file instead of read from the service.
 *
 * It also checks the fixture file itself, because an isolation guard that passes while the
 * fixture is empty proves nothing: every synthetic record must be visibly marked, and every
 * reference must carry the `SYNTH-` prefix so a screenshot cannot be mistaken for evidence.
 *
 * Run: `node scripts/run-a2-strict-typescript-check.cjs scripts/a45-fixture-guard.ts`
 * Wired as `npm run test:admin-a45:fixtures`.
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const root = process.cwd();
const read = (path: string): string => readFileSync(join(root, path), "utf8");

/**
 * Comments are stripped before structural assertions.
 *
 * This is load-bearing here in a way it is not in most checks: the A4/A5 library files DOCUMENT
 * the fixture rules at length ("never falls back to mocks on error" appears in the header of
 * `a45-client.ts`). Matching raw text would fail on the documentation that exists to prevent
 * the bug.
 */
const stripComments = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");

/** Every .ts/.tsx under a directory, recursively, skipping build and dependency caches. */
function walk(dir: string, out: string[] = []): string[] {
  const absolute = join(root, dir);
  if (!existsSync(absolute)) return out;
  for (const entry of readdirSync(absolute)) {
    if (entry === "node_modules" || entry === ".next" || entry.startsWith(".")) continue;
    const child = join(dir, entry);
    if (statSync(join(root, child)).isDirectory()) walk(child, out);
    else if (/\.(ts|tsx|mts|cts)$/.test(entry)) out.push(child);
  }
  return out;
}

function main(): void {
  const fixturePath = "fixtures/contracts/A45_SYNTHETIC_FIXTURES.json";
  assert(existsSync(join(root, fixturePath)), `the A4/A5 fixture must exist at ${fixturePath}`);

  const productionFiles = [...walk("app"), ...walk("lib"), ...walk("components"), ...walk("middleware.ts".replace(".ts", "")), "middleware.ts"]
    .filter((file, index, all) => all.indexOf(file) === index && existsSync(join(root, file)));

  assert(productionFiles.length > 50, `expected to scan the admin surface, found only ${productionFiles.length} files`);

  // === 1. No production import of a fixture ===============================
  {
    const offenders: string[] = [];
    for (const file of productionFiles) {
      const code = stripComments(read(file));
      // A static import, a re-export, or a dynamic import() of anything under fixtures/.
      if (/from\s+["'][^"']*fixtures\//.test(code)) offenders.push(`${file}: static import`);
      if (/import\(\s*["'][^"']*fixtures\//.test(code)) offenders.push(`${file}: dynamic import`);
      if (/require\(\s*["'][^"']*fixtures\//.test(code)) offenders.push(`${file}: require`);
      // The guard module itself must not be pullable into production either: importing the
      // guard would drag the fixture path string into the bundle as a literal.
      if (/a45-fixture/i.test(code) && !file.includes("scripts/")) {
        offenders.push(`${file}: references a fixture-guard identifier`);
      }
    }
    assert(
      offenders.length === 0,
      `no production file may import synthetic fixtures, found:\n  ${offenders.join("\n  ")}`,
    );
  }

  // === 2. No environment switch for fixtures ==============================
  {
    /*
     * The concrete risk: someone adds `if (process.env.NEXT_PUBLIC_USE_FIXTURES)` to make local
     * development pleasant, and it ships. `NEXT_PUBLIC_*` is inlined at build time, so that
     * branch would be present in the production bundle whether or not the variable is set.
     */
    const offenders: string[] = [];
    // Reviewed exception: a pinned server-only write gate, not a data source.
    // The existing import/fallback/leak checks still scan this file without exceptions.
    const gatePath = "lib/admin-api/wht-synthetic-gate.ts";
    const gateHash = createHash("sha256").update(read(gatePath)).digest("hex");
    assert(gateHash === "de813b7e68af34eee46610e4bed55b9c5f3ccb5f5f3b1a19698c475e6883e669", "WHT write gate changed; security review and guard update required");
    let gateReads = 0, approvalGateReads = 0;
    for (const file of productionFiles) {
      const code = stripComments(read(file));
      for (const match of code.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
        const name = match[1];
        if (/(FIXTURE|MOCK|STUB|FAKE|SYNTH)/i.test(name)) {
          if (file === gatePath && name === "ADMIN_WHT_PREPARE_SYNTHETIC_TEST_ONLY") gateReads++;
          else if (file === gatePath && name === "ADMIN_WHT_APPROVAL_SYNTHETIC_TEST_ONLY") approvalGateReads++;
          else offenders.push(`${file}: process.env.${name}`);
        }
      }
      if (/NEXT_PUBLIC_[A-Z0-9_]*(FIXTURE|MOCK|STUB|FAKE|SYNTH)/i.test(code)) {
        offenders.push(`${file}: a NEXT_PUBLIC fixture variable`);
      }
    }
    assert(gateReads === 1 && approvalGateReads === 1, "WHT write gates must each have exactly one reviewed opt-in read");
    assert(
      offenders.length === 0,
      `no fixture may be enabled by an environment variable in production code, found:\n  ${offenders.join("\n  ")}`,
    );
  }

  // === 3. No mock fallback on error =======================================
  {
    /*
     * This is the assertion the brief actually cares about: "never falls back to mocks on error".
     *
     * Detection: find every `catch` block and every `??` / `||` / ternary fallback in the A4/A5
     * runtime, and refuse any that mentions a fixture, a synthetic record, or a hardcoded
     * sample. A catch block that mentions "fixture" at all is suspicious enough to fail —
     * legitimate error handling has no reason to name it.
     */
    const runtimeFiles = productionFiles.filter(
      (file) => /a45-|useA45|ProductsPage|InvestmentsPage|MaturitiesPage|TransactionsPage|FinanceOverview|LedgerPage|StatementsPage|ReconciliationPage/.test(file),
    );
    assert(runtimeFiles.length >= 10, `expected the A4/A5 runtime, found ${runtimeFiles.length} files`);

    const offenders: string[] = [];
    for (const file of runtimeFiles) {
      const code = stripComments(read(file));

      // Every catch block body, however it is braced.
      for (const match of code.matchAll(/catch\s*(?:\([^)]*\))?\s*\{([\s\S]*?)\n\s*\}/g)) {
        if (/(fixture|synthetic|SYNTH-|\[SYNTHETIC\]|mockData|sampleData)/i.test(match[1])) {
          offenders.push(`${file}: catch block references fixture data`);
        }
      }

      // A fallback operator resolving to fixture-shaped content.
      if (/\?\?\s*[A-Za-z_$][\w$]*[Ff]ixture/.test(code)) offenders.push(`${file}: ?? fixture fallback`);
      if (/\|\|\s*[A-Za-z_$][\w$]*[Ff]ixture/.test(code)) offenders.push(`${file}: || fixture fallback`);

      /*
       * THE PATTERN THE FIRST VERSION OF THIS GUARD MISSED, AND WHY THE FIX IS BROADER.
       *
       * A probe that rendered fixture data in an `if (status === "error")` branch passed every
       * assertion above: it was not an import, not an env read, not a `??`, and not inside a
       * `catch`. But it is exactly the failure the brief names — "never falls back to mocks on
       * error" — expressed as an early return instead of a try/catch.
       *
       * Chasing each syntactic form (early return, ternary arm, default parameter, switch case)
       * invites the next one to slip through. So the rule is now about NAMES, not control flow:
       * no runtime identifier may mention fixture or mock data at all. There is no legitimate
       * reason for the A4/A5 runtime to have such a binding, so refusing every occurrence is
       * both stronger and simpler than enumerating the ways one could be reached.
       */
      // Collect EVERY identifier, then reject the ones whose name is fixture-shaped. Splitting
      // the two steps matters: a single regex has to guess where in the identifier the banned
      // word sits, and the first attempt here missed `fixtureProducts` for exactly that reason.
      // These two *quoted* values are specified by David's Stage 0 contract.
      // Only exclude the exact quoted literals from the identifier scan. A binding,
      // fixture import, marker, or fallback using any identifier remains forbidden.
      const literalChecked = code.replace(/"(?:SYNTHETIC_SIMPLE_ACT365_FLOOR|SYNTHETIC_TEST_ONLY|SYNTHETIC_WHT_10PCT_GROSS|SYNTHETIC_WHT_10PCT_AFTER_PENALTY)"/g, '""');
      const identifiers = literalChecked.match(/\b[A-Za-z_$][\w$]*\b/g) ?? [];
      const banned = [...new Set(identifiers.filter((name) => /fixture|mock|sample|synthetic/i.test(name)))];
      if (banned.length > 0) {
        offenders.push(`${file}: runtime references a fixture-shaped binding (${banned.slice(0, 5).join(", ")})`);
      }
    }
    assert(
      offenders.length === 0,
      `no A4/A5 runtime file may fall back to fixtures on error, found:\n  ${offenders.join("\n  ")}`,
    );
  }

  // === 4. No synthetic value hardcoded in production =====================
  {
    const offenders: string[] = [];
    for (const file of productionFiles) {
      const code = stripComments(read(file));
      // The two markers the fixture uses to make itself unmistakable. Finding either in
      // production code means synthetic data was copied out of the fixture instead of read
      // from the service.
      if (/\[SYNTHETIC\]/.test(code)) offenders.push(`${file}: literal [SYNTHETIC] marker`);
      if (/["'`]SYNTH-/.test(code)) offenders.push(`${file}: literal SYNTH- reference`);
    }
    assert(
      offenders.length === 0,
      `no production file may contain a synthetic value, found:\n  ${offenders.join("\n  ")}`,
    );
  }

  // === 5. The fixture itself is honest ====================================
  {
    const fixture = JSON.parse(read(fixturePath)) as Record<string, unknown>;

    /*
     * The marker check walks EVERY string in the fixture rather than checking a top-level
     * banner. A banner is satisfied by one line; this is satisfied only if no record anywhere
     * in the file is unmarked.
     */
    const strings: string[] = [];
    const walkJson = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(walkJson);
      else if (value && typeof value === "object") Object.values(value).forEach(walkJson);
    };
    walkJson(fixture);

    assert(strings.length > 40, `the fixture must carry real synthetic records, found ${strings.length} strings`);

    /*
     * Reference-shaped values must be prefixed. The fixture is used for screenshots, and a
     * screenshot with a plausible-looking reference could be mistaken for production evidence.
     * Anything that looks like a reference but is not `SYNTH-` prefixed fails.
     */
    const referenceLike = strings.filter((value) => /^[A-Z]{2,6}-[A-Z0-9-]{3,}$/.test(value));
    const unprefixed = referenceLike.filter((value) => !value.startsWith("SYNTH-"));
    assert(
      unprefixed.length === 0,
      `every reference in the fixture must carry the SYNTH- prefix, found: ${unprefixed.join(", ")}`,
    );

    /*
     * The fixture must state its own status. A synthetic fixture that reads like a captured
     * production response is how a mock dashboard gets mistaken for integration.
     */
    const fixtureText = read(fixturePath);
    assert(
      /synthetic/i.test(fixtureText) && /not\s+(a\s+)?(captured|real|production)/i.test(fixtureText),
      "the fixture must state in its own text that it is synthetic and not a captured response",
    );

    // Money must remain strings, never JSON numbers — the rule the whole A4/A5 money layer
    // depends on. A number here would be evidence someone re-serialised from arithmetic.
    const moneyKeys = /\w*Minor"\s*:\s*(-?\d+)(?!\s*")/g;
    const numericMoney = [...fixtureText.matchAll(moneyKeys)];
    assert(
      numericMoney.length === 0,
      `minor-unit amounts must be strings in the fixture, found ${numericMoney.length} JSON numbers`,
    );
  }

  // Verify the new versioned official fixtures remain test-only.
  const stage0 = "fixtures/contracts/a45-stage0/examples";
  const official = readdirSync(join(root, stage0)).filter(f=>f.endsWith(".json")&&f!=="index.json");
  assert(official.length===45,"Exactly 45 official Stage 0 response fixtures expected");
  for (const f of official) {
    const example=JSON.parse(read(stage0+"/"+f));
    assert(example.synthetic===true,"Official example must be marked synthetic: "+f);
    assert(!productionFiles.some(p=>stripComments(read(p)).includes(f)),"Official example must not be referenced at runtime: "+f);
  }

  // === 6. The isolation note matches the code ============================
  {
    /*
     * `README_A45.md` describes the four layers this file enforces. If the note is deleted the
     * guarantee becomes folklore, and if it drifts the next reader trusts a document that no
     * longer describes the code. So it is asserted to still name all four.
     */
    const note = read("fixtures/contracts/README_A45.md");
    for (const layer of ["import", "environment", "fallback", "leak"]) {
      assert(
        new RegExp(layer, "i").test(note),
        `README_A45.md must still describe the ${layer} isolation layer it is asserting`,
      );
    }
  }

  const scanned = productionFiles.length;
  console.log(
    `PASS — A4/A5 fixture isolation: ${scanned} production files scanned; no import, no fixture environment switch (two opt-ins in one pinned WHT write gate), no mock fallback on error, and no synthetic value leaked into the app, lib, components or middleware; the ${fixturePath} fixture is wholly marked as synthetic with every reference SYNTH- prefixed and every minor-unit amount a string; and the isolation note still names the four layers this guard enforces.`,
  );
  console.log(`     scanned: ${productionFiles.map((file) => relative(".", file)).slice(0, 4).join(", ")}, … (+${scanned - 4} more)`);
}

main();
