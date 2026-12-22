"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),ts=require("typescript");
require.extensions[".ts"]=(m,file)=>m._compile(ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const {buildA67Query:build}=require("../../lib/admin-api/a67-query.ts"),q=s=>new URLSearchParams(s),today="2026-11-17";
test("valid query is canonicalized in contract order",()=>{
 assert.deepEqual(build("listNotificationTemplates",q("status=ACTIVE&pageSize=20&category=SECURITY"),today),{ok:true,query:"pageSize=20&category=SECURITY&status=ACTIVE"});
 assert.equal(build("getTrialBalance",q("asOf=2026-11-16&currency=NGN"),today).ok,true);
});
test("unknown, repeated, invalid, missing and inappropriate query keys are rejected",()=>{
 for(const [op,s] of [["noOperation",""],["getTrialBalance",""],["getTrialBalance","currency=USD"],["getTrialBalance","currency=NGN&currency=NGN"],["getTrialBalance","currency=NGN&surprise=x"],["getTrialBalance","currency=NGN&asOf=2026-02-30"],["getNotificationChannels","page=1"],["listNotificationTemplates","pageSize=101"],["listInvestorNotifications","pageSize=51"],["listNotificationDeliveries","channel=SMS"]])assert.equal(build(op,q(s),today).ok,false,op+" "+s);
});
test("trial balance refuses future, mixed and incomplete date modes and oversized ranges",()=>{
 for(const s of ["currency=NGN&asOf=2026-11-18","currency=NGN&asOf=2026-11-01&dateFrom=2026-10-01&dateTo=2026-10-31","currency=NGN&dateFrom=2026-10-01","currency=NGN&dateFrom=2023-01-01&dateTo=2026-10-01","currency=NGN&dateFrom=2026-10-10&dateTo=2026-10-01"])assert.equal(build("getTrialBalance",q(s),today).ok,false,s);
 assert.equal(build("getTrialBalance",q("currency=NGN&dateFrom=2025-01-01&dateTo=2026-10-01"),today).ok,true);
});
