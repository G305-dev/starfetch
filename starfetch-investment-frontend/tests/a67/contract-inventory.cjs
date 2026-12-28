"use strict";
const {test}=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"), crypto=require("node:crypto"), ts=require("typescript");
require.extensions[".ts"]=(m,file)=>m._compile(ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const base="tests/a67/contract-060/", raw=fs.readFileSync(base+"ADMIN_A6_A7_OPENAPI.json"), spec=JSON.parse(raw), fixtures=JSON.parse(fs.readFileSync(base+"ADMIN_A6_A7_FIXTURES.json"));
const inventory=require("../../lib/admin-api/operations-a67-contract.ts");
test("contract inventory is exactly the published route matrix and remains segregated by realm",()=>{
 assert.equal(spec.info.version,"0.6.0-a6a7");
 assert.deepEqual(inventory.A67_CONTRACT_ROUTE_MATRIX,spec["x-starfetch-route-matrix"]);
 assert.equal(inventory.A67_ADMIN_CONTRACT_OPERATIONS.length,32);
 assert.equal(inventory.A67_INVESTOR_CONTRACT_OPERATIONS.length,3);
 const ops=Object.entries(spec.paths).flatMap(([path,methods])=>Object.entries(methods).filter(([method])=>["get","post","patch","put","delete"].includes(method)).map(([method,op])=>[method.toUpperCase(),path,op.operationId]));
 assert.equal(ops.length,35);
 assert.deepEqual(new Set(inventory.A67_CONTRACT_ROUTE_MATRIX.map(x=>[x.method,x.path,x.operationId].join(" "))),new Set(ops.map(x=>x.join(" "))));
 assert.equal(new Set(inventory.A67_CONTRACT_ROUTE_MATRIX.map(x=>x.operationId)).size,35);
});
test("95 synthetic fixtures reference the exact supplied contract and documented operations",()=>{
 assert.equal(fixtures.contractSha256,crypto.createHash("sha256").update(raw).digest("hex"));
 assert.equal(Object.keys(fixtures.fixtures).length,95);
 const ops=new Set(inventory.A67_CONTRACT_ROUTE_MATRIX.map(x=>x.operationId));
 const covered=new Set();
 for(const fixture of Object.values(fixtures.fixtures)){assert.ok(ops.has(fixture.operationId));covered.add(fixture.operationId);assert.ok(Number.isInteger(fixture.status));assert.ok(fixture.response);}
 assert.deepEqual(covered,ops);
});
test("governed actions and campaign publication policy remain documented",()=>{
 assert.equal(spec["x-starfetch-action-matrix"].length,5);
 assert.equal(spec["x-starfetch-step-up-operations"].length,8);
 assert.equal(inventory.A67_INVESTOR_CONTRACT_OPERATIONS.every(x=>x.path.startsWith("/me/")),true);
});
