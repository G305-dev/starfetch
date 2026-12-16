"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), ts = require("typescript"), path = require("path"), Module = require("module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (name, ...rest) { return resolve.call(this, name.startsWith("@/") ? path.resolve(name.slice(2)) : name, ...rest); };
require.extensions[".ts"] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file,"utf8"), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const spec = JSON.parse(fs.readFileSync("tests/a45/contract-040/ADMIN_A4_A5_OPENAPI_0.4.0.json", "utf8"));
const labels = require("../../lib/admin-api/a45-enums.ts");
const historical = require("../../lib/admin-api/a45-contract-040-blockers.ts");
test("all 74 official blocker labels exactly match 0.4.0", () => {
 assert.equal(Object.keys(spec["x-starfetch-blocker-labels"]).length, 74);
 assert.deepEqual(historical.A45_040_BLOCKER_LABELS, spec["x-starfetch-blocker-labels"]);
 for (const [code,label] of Object.entries(spec["x-starfetch-blocker-labels"])) assert.equal(historical.A45_040_BLOCKER_LABELS[code],label);
});
test("unknown or inherited names remain unknown and use the contract fallback", () => {
 for (const code of ["SOMETHING_NEW", "constructor", "toString", "__proto__"]) {
  assert.deepEqual(labels.blockerLabel(code), {label:spec["x-starfetch-blocker-fallback-label"]+" ("+code+")",understood:false});
  assert.equal(labels.allBlockersUnderstood([code]), false);
 }
});
