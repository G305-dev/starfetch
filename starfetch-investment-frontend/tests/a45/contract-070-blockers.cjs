"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), ts = require("typescript");
require.extensions[".ts"] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file,"utf8"), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const spec = JSON.parse(fs.readFileSync("tests/a45/contract-070/ADMIN_A4_A5_OPENAPI_0.7.0.json", "utf8"));
const labels = require("../../lib/admin-api/a45-enums.ts");
test("all 107 official blocker labels exactly match 0.7.0", () => {
 assert.equal(Object.keys(spec["x-starfetch-blocker-labels"]).length,107);
 assert.deepEqual(labels.A45_BLOCKER_LABELS,spec["x-starfetch-blocker-labels"]);
 for (const [code,label] of Object.entries(spec["x-starfetch-blocker-labels"])) assert.deepEqual(labels.blockerLabel(code),{label,understood:true});
});
test("unknown and inherited codes remain blocked", () => {
 for (const code of ["SOMETHING_NEW","constructor","toString","__proto__"]) {
  assert.deepEqual(labels.blockerLabel(code),{label:spec["x-starfetch-blocker-fallback-label"]+" ("+code+")",understood:false});
  assert.equal(labels.allBlockersUnderstood([code]),false);
 }
});
