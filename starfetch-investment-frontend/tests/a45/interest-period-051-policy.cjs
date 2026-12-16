"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),ts=require("typescript"),path=require("path"),Module=require("module");
const original=Module._resolveFilename;Module._resolveFilename=function(n,...a){return original.call(this,n.startsWith("@/")?path.resolve(n.slice(2)):n,...a)};
require.extensions[".ts"]=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,f);
const {authorizedInterestPeriod051}=require("../../lib/admin-api/a45-policy.ts"),f=require("./contract-051/ADMIN_A4_A5_FIXTURES_0.5.1.json").fixtures;
test("period settlement requires exact backend capability, permission, feature gates and binding",()=>{
 const scope=structuredClone(f["getCapabilities.200"].response.data),p=structuredClone(f["getInterestSchedule.200.quarterly"].response.data.entries[1]),actor=scope.viewer.staffId,key="INTEREST_PAYMENT_SETTLEMENT",permissions=["maturities.settlement.request"];
 scope.actions[key]={request:true,decide:false,makerPermission:"maturities.settlement.request",checkerPermission:"maturities.settlement.verify",feature:"ENABLED"};scope.permissions.push("maturities.settlement.request");
 const previous=process.env.NODE_ENV,win=global.window;process.env.NODE_ENV="development";global.window={location:{hostname:"admin.a45.test"}};
 const check=(s=scope,period=p,perms=permissions)=>authorizedInterestPeriod051(s,actor,perms,period,period.periodId,period.version);
 try{assert.equal(check(),true);assert.equal(check(scope,p,[]),false);for(const change of [v=>v.availableActions[key].state="BLOCKED",v=>v.availableActions[key].blockers=["INTEREST_PERIOD_NOT_DUE"],v=>v.stepUp[key].targetVersion=2,v=>v.etag='"2"',v=>v.availableActions[key].checkerPermission="invalid"]){let v=structuredClone(p);change(v);assert.equal(check(scope,v),false)}for(const name of ["GOVERNANCE","INVESTOR_ACCOUNTS","PRODUCTS_INVESTMENTS","FINANCIAL_LEDGER","INVESTMENT_LIFECYCLE"]){let s=structuredClone(scope);s.features[name].state="UNAVAILABLE";assert.equal(check(s),false,name)}global.window.location.hostname="real.example";assert.equal(check(),false);global.window.location.hostname="admin.a45.test";process.env.NODE_ENV="production";assert.equal(check(),false)}finally{process.env.NODE_ENV=previous;global.window=win}
});
