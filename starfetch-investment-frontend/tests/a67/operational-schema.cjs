"use strict";
const {test}=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"), ts=require("typescript"),path=require("node:path"),Module=require("node:module");
const resolve=Module._resolveFilename;Module._resolveFilename=function(name,...rest){return resolve.call(this,name.startsWith("@/")?path.resolve(name.slice(2)):name,...rest)};
require.extensions[".ts"]=(m,file)=>m._compile(ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const {validOperationalResponse,validOperationalRequest}=require("../../lib/admin-api/operational-contract-validate.ts");
const a45=JSON.parse(fs.readFileSync("tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json"));
const a67=JSON.parse(fs.readFileSync("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json"));
for(const [contract,fixture] of [["a45",a45],["a67",a67]])test(`${contract} every supplied response passes its operation and status schema`,()=>{
 let count=0;
 for(const [name,outer] of Object.entries(fixture.fixtures)){
  const item=contract==="a45"?outer.body:outer;
  assert.equal(validOperationalResponse(contract,item.operationId,item.status,item.response),true,name);count++;
 }
 assert.equal(count,contract==="a45"?100:95);
});
test("validators refuse unknown operations, unexpected statuses, malformed envelopes and forged requests",()=>{
 assert.equal(validOperationalResponse("a45","notAnOperation",200,{}),false);
 assert.equal(validOperationalResponse("a67","getTrialBalance",299,{}),false);
 assert.equal(validOperationalResponse("a67","getTrialBalance",200,{data:{},meta:{}}),false);
 assert.equal(validOperationalRequest("a67","createNotificationRequest",{bogus:true}),false);
 assert.equal(validOperationalRequest("a45","prepareWhtRemittanceBatch",{bogus:true}),false);
 assert.equal(validOperationalRequest("a67","getTrialBalance",{}),false);
});
test("multiline notification content is retained without weakening the financial validator",()=>{
 const template=a67.fixtures["createNotificationTemplate.201"];
 assert.match(template.response.data.versions[0].bodyText,/\n/);
 assert.equal(validOperationalResponse("a67",template.operationId,template.status,template.response),true);
 const malformed=structuredClone(template.response);malformed.data.versions[0].bodyText="bad\u0000text";
 assert.equal(validOperationalResponse("a67",template.operationId,template.status,malformed),false);
});
