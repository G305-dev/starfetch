"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),ts=require("typescript");
require.extensions[".ts"]=(m,file)=>m._compile(ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const {validA67Response:valid}=require("../../lib/admin-api/a67-response-semantics.ts"),fixtures=JSON.parse(fs.readFileSync("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json")).fixtures;
test("all 95 supplied response fixtures satisfy schema and critical semantic checks",()=>{
 for(const [key,x] of Object.entries(fixtures))assert.equal(valid(x.operationId,x.status,x.response),true,key);
});
test("inconsistent balances cannot be stated or replaced by evidence numbers",()=>{
 const x=structuredClone(fixtures["getAccountBalances.200.INCONSISTENT"]);x.response.data.balances[0].postedCashMinor="0";
 assert.equal(valid(x.operationId,x.status,x.response),false);
});
test("campaign publish, unapproved marketing and unavailable channels remain blocked",()=>{
 let x=structuredClone(fixtures["getCampaign.200"]);x.response.data.availableActions.publish.state="AVAILABLE";assert.equal(valid(x.operationId,x.status,x.response),false);
 x=structuredClone(fixtures["getNotificationChannels.200"]);x.response.data.channels.find(c=>c.channel==="SMS").status="AVAILABLE";assert.equal(valid(x.operationId,x.status,x.response),false);
});
test("uncertain delivery is not portrayed as delivered or retried automatically",()=>{
 let x=structuredClone(fixtures["getNotificationDelivery.200"]);x.response.data.statusLabel="Delivered";assert.equal(valid(x.operationId,x.status,x.response),false);
 x=structuredClone(fixtures["getNotificationDelivery.200"]);x.response.data.nextAttemptAt="2026-12-18T00:00:00.000Z";assert.equal(valid(x.operationId,x.status,x.response),false);
});
