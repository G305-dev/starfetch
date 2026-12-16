"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),ts=require("typescript"),path=require("path"),Module=require("module");
const original=Module._resolveFilename;Module._resolveFilename=function(n,...a){return original.call(this,n.startsWith("@/")?path.resolve(n.slice(2)):n,...a)};
require.extensions[".ts"]=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,f);
const {validResponseSchema040,validRequestSchema040}=require("../../lib/admin-api/a45-contract-040-validate.ts");
const {OPERATIONS_040}=require("../../lib/admin-api/a45-contract-040-schema.ts");
const fixtures=require("./contract-040/ADMIN_A4_A5_RESPONSE_FIXTURES_0.4.0.json").fixtures;
test("all official response fixtures validate using 0.4.0 metadata",()=>{
 assert.equal(Object.keys(fixtures).length,62); assert.equal(Object.keys(OPERATIONS_040).length,29);
 const failures=[];for(const [name,f] of Object.entries(fixtures))if(!validResponseSchema040(f.operationId,f.status,f.response))failures.push(name);
 assert.deepEqual(failures,[]);
});
test("unknown operations, unknown statuses, malformed envelopes and undeclared keys are refused",()=>{
 assert.equal(validResponseSchema040("constructor",200,{}),false);
 assert.equal(validResponseSchema040("getProduct",777,{}),false);
 for (const [name,f] of Object.entries(fixtures)) {
  assert.equal(validResponseSchema040(f.operationId,f.status,null),false,name);
  assert.equal(validResponseSchema040(f.operationId,f.status,{...f.response,__unexpected:true}),false,name);
 }
 assert.equal(validRequestSchema040("constructor",{}),false);
 assert.equal(validRequestSchema040("getProduct",{}),false);
});
test("schema-valued additionalProperties are validated, not accepted unchecked",()=>{
 const f=structuredClone(fixtures["getCapabilities.200.json"]);
 f.response.data.actions.INVESTMENT_REDEMPTION.request="yes";
 assert.equal(validResponseSchema040(f.operationId,200,f.response),false);
});
test("all official successful request bodies match their request schemas",()=>{
 let count=0; for(const f of Object.values(fixtures))if(f.status<300&&f.request?.body){
  assert.equal(validRequestSchema040(f.operationId,f.request.body),true,f.operationId);count++;
  assert.equal(validRequestSchema040(f.operationId,{...f.request.body,unexpected:true}),false,f.operationId);
 }
 assert.equal(count,13);
});
