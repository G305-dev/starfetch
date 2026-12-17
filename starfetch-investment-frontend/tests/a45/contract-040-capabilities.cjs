"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),ts=require("typescript"),path=require("path"),Module=require("module");
const original=Module._resolveFilename;Module._resolveFilename=function(n,...a){return original.call(this,n.startsWith("@/")?path.resolve(n.slice(2)):n,...a)};
require.extensions[".ts"]=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,f);
const {directDecision040}=require("../../lib/admin-api/a45-capabilities-040.ts");
const f=require("./contract-040/ADMIN_A4_A5_RESPONSE_FIXTURES_0.4.0.json").fixtures;
const viewer=f["getCapabilities.200.json"].response.data.viewer.staffId;
test("backend actions control direct availability, not roles",()=>{
 const e=f["getCapabilities.200.json"].response;
 assert.equal(directDecision040(e,viewer,"PRODUCT_DRAFT_CREATE").allowed,true);
 assert.equal(directDecision040(e,viewer,"STATEMENT_IMPORT").state,"DENIED");
 const noRoles=structuredClone(e);noRoles.data.viewer.roles=[];
 assert.equal(directDecision040(noRoles,viewer,"PRODUCT_DRAFT_CREATE").allowed,true);
 assert.equal(directDecision040(e,"00000000-0000-4000-8000-000000000001","PRODUCT_DRAFT_CREATE").allowed,false);
});
test("ledger-off permits prepare but shows lifecycle unavailable",()=>{
 const e=f["getCapabilities.200.ledger-off.json"].response;
 const prepare=directDecision040(e,viewer,"INVESTMENT_PREPARE");
 assert.equal(prepare.allowed,true);assert.equal(prepare.completionAvailable,false);assert.equal(prepare.completionDependsOn,"INVESTMENT_LIFECYCLE");
 assert.equal(directDecision040(e,viewer,"TRANSACTION_PREPARE").state,"UNAVAILABLE");
});
test("missing or conflicting authority always fails closed",()=>{
 for(const change of [
  e=>delete e.data.directActions.PRODUCT_DRAFT_CREATE,
  e=>e.data.directActions.PRODUCT_DRAFT_CREATE.available=false,
  e=>e.data.directActions.PRODUCT_DRAFT_CREATE.hasPermission=false,
  e=>e.data.directActions.PRODUCT_DRAFT_CREATE.featureState="UNAVAILABLE",
  e=>e.data.directActions.PRODUCT_DRAFT_CREATE.blockers=["POLICY_NOT_CONFIGURED"],
 ]) {const e=structuredClone(f["getCapabilities.200.json"].response);change(e);assert.equal(directDecision040(e,viewer,"PRODUCT_DRAFT_CREATE").allowed,false);}
 assert.equal(directDecision040(null,viewer,"PRODUCT_DRAFT_CREATE").allowed,false);
});

test("inspection exposes the surfaces, not any direct action",()=>{
 const e=structuredClone(f["getCapabilities.200.json"].response);
 e.data.features.INVESTMENT_LIFECYCLE.state="UNAVAILABLE";
 for(const [action,a] of Object.entries(e.data.directActions)){
  a.state="UNAVAILABLE";a.available=false;a.blockers=["FEATURE_DEPENDENCY_UNAVAILABLE"];
  if(a.completionDependsOn!==null)a.completionAvailable=false;
  const verdict=directDecision040(e,viewer,action);
  assert.equal(verdict.state,"UNAVAILABLE");assert.equal(verdict.allowed,false);
 }
});
