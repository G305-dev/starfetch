"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),ts=require("typescript"),path=require("path"),Module=require("module");
const original=Module._resolveFilename;Module._resolveFilename=function(n,...a){return original.call(this,n.startsWith("@/")?path.resolve(n.slice(2)):n,...a)};
require.extensions[".ts"]=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,f);
const {A45_OPERATIONS,a45Operation}=require("../../lib/admin-api/operations-a45.ts"),{matchA4Route,matchA5Route}=require("../../lib/admin-api/a45-routes.ts"),{buildA45Query}=require("../../lib/admin-api/a45-query.ts"),{validateA45Body}=require("../../lib/admin-api/a45-body.ts"),{validA45Response}=require("../../lib/admin-api/a45-response.ts"),{Intent45}=require("../../lib/admin-api/a45-intent.ts"),{A45_STEP_UP_ACTION_NAMES}=require("../../lib/admin-api/step-up-registry.ts");
const spec=require("./contract-040/ADMIN_A4_A5_OPENAPI_0.4.0.json"), fixtures=require("./contract-040/ADMIN_A4_A5_RESPONSE_FIXTURES_0.4.0.json").fixtures;
const id="00000000-0000-4000-8000-000000000303";
test("28 A4/A5 routes plus the existing A2 capabilities route cover all 29 methods and paths",()=>{
 const all=Object.entries(spec.paths).flatMap(([p,ms])=>Object.entries(ms).filter(([m])=>["get","post","patch"].includes(m)).map(([m])=>[m.toUpperCase(),p]));
 assert.equal(all.length,29);assert.equal(A45_OPERATIONS.length,28);assert.equal(A45_STEP_UP_ACTION_NAMES.length,17);
 for(const [method,p] of all){if(p==="/governance/capabilities"){assert.equal(method,"GET");continue}const o=A45_OPERATIONS.find(x=>x.method===method&&x.path===p);assert.ok(o,method+" "+p);const parts=p.replace(/\{\w+\}/g,id).slice(1).split("/");const a=[matchA4Route(parts,method),matchA5Route(parts,method)].filter(x=>x.ok);assert.equal(a.length,1);assert.equal(a[0].operation,o.id)}
});
test("quote query validation is closed, byte-exact and does not accept malformed financial amounts",()=>{
 assert.deepEqual(buildA45Query("redemptionQuote",{principalMinor:"10000000"}),{ok:true,query:"principalMinor=10000000"});
 for(const n of ["0","-1","1.2","01","1000000000000000"])assert.equal(buildA45Query("redemptionQuote",{principalMinor:n}).ok,false);
 assert.equal(buildA45Query("rolloverQuote",{option:"PRINCIPAL_ONLY",targetTermVersionId:id}).ok,true);
 assert.equal(buildA45Query("rolloverQuote",{option:"OTHER"}).ok,false);assert.equal(buildA45Query("rolloverQuote",{targetTermVersionId:"fake"}).ok,false);
});
test("draft PATCH uses idempotency and exact retries keep key and payload",()=>{
 assert.equal(a45Operation("productDraftUpdate").idempotency,"required");
 const intent={actor:id,operation:"productDraftUpdate",path:"/products/"+id+"/draft",targetId:id,version:1,ifMatch:'"1"',bodyText:'{"name":"Test"}'};
 const guard=new Intent45();assert.equal(guard.begin(intent,false,()=>"original-key"),"original-key");guard.finish("unknown");
 assert.equal(guard.begin({...intent,bodyText:'{"name":"Changed"}'},true,()=>"new-key"),null);
 assert.equal(guard.begin(intent,true,()=>"new-key"),"original-key");
});
test("corrected draft receipt passes and inconsistent name/version are refused",()=>{
 const f=fixtures["updateProductDraft.200.json"],op=a45Operation("productDraftUpdate"),param={productId:f.response.data.productId},check=(v)=>validA45Response(op,200,v,param,f.request.body,f.request.headers["If-Match"]);
 assert.equal(check(f.response),true);let invalid=structuredClone(f.response);invalid.data.name="Wrong name";assert.equal(check(invalid),false);
 invalid=structuredClone(f.response);invalid.data.stepUp.PRODUCT_APPROVE.targetVersion=1;assert.equal(check(invalid),false);
});
test("quote and funding release request bodies stay exact and reject unknown fields",()=>{
 for(const n of ["requestInvestmentChange.202.redemption-partial.json","requestInvestmentChange.202.rollover.json"]){const b=fixtures[n].request.body;assert.equal(validateA45Body("investmentChangeRequest",b).ok,true,n);assert.equal(validateA45Body("investmentChangeRequest",{...b,unknown:true}).ok,false,n)}
 const release={action:"INVESTMENT_FUNDING_RELEASE",reason:"Synthetic documented reason",reasonCode:"BOOKING_BLOCKED"};
 assert.equal(validateA45Body("investmentChangeRequest",release).ok,true);assert.equal(validateA45Body("investmentChangeRequest",{...release,reasonCode:"MADE_UP"}).ok,false);
});
test("partial-redemption fixture is not silently accepted with an inconsistent funding amount",()=>{
 const f=fixtures["getInvestment.200.partially-redeemed.json"],d=f.response.data;
 assert.equal(d.funding.amountMinor,d.requestedAmountMinor);
 assert.equal(validA45Response(a45Operation("investment"),200,f.response,{investmentId:d.investmentId}),true);
 const inconsistent=structuredClone(f.response);inconsistent.data.funding.amountMinor="25000000";
 assert.equal(validA45Response(a45Operation("investment"),200,inconsistent,{investmentId:d.investmentId}),false);
});
test("new 0.4.0 lifecycle and journal filters are accepted",()=>{
 for(const [op,key,value] of [["investments","status","FUNDING_RELEASED"],["maturities","status","REDEEMED"],["maturities","status","ROLLED_OVER"],["financeLedger","sourceType","INVESTMENT_REDEMPTION"],["financeLedger","sourceType","INVESTMENT_ROLLOVER"]]) assert.equal(buildA45Query(op,{[key]:value}).ok,true,op+":"+value);
});
test("redemption and rollover receipts cannot change the quote or consent",()=>{
 for(const n of ["requestInvestmentChange.202.redemption-partial.json","requestInvestmentChange.202.rollover.json"]){
  const f=fixtures[n],op=a45Operation("investmentChangeRequest"),p={investmentId:f.response.data.target.id},check=x=>validA45Response(op,202,x,p,f.request.body,f.request.headers["If-Match"]);
  assert.equal(check(f.response),true,n);let r=structuredClone(f.response);r.data.details.quoteHash="a".repeat(64);assert.equal(check(r),false,n);
  if(n.includes("rollover")){r=structuredClone(f.response);r.data.details.consent.termsContentHash="b".repeat(64);assert.equal(check(r),false,n)}
 }
});
test("quote responses must correspond to the requested target and query",()=>{
 const f=fixtures["getRedemptionQuote.200.partial.json"],op=a45Operation("redemptionQuote"),q=f.response.data.quote,p={investmentId:q.investmentId};
 assert.equal(validA45Response(op,200,f.response,p,{},null,"principalMinor="+q.principalMinor),true);
 assert.equal(validA45Response(op,200,f.response,p,{},null,"principalMinor=1"),false);
 assert.equal(validA45Response(op,200,f.response,{investmentId:id}, {},null,"principalMinor="+q.principalMinor),q.investmentId===id);
 const r=fixtures["getRolloverQuote.200.json"].response,ro=a45Operation("rolloverQuote"),rp={investmentId:r.data.quote.investmentId};
 assert.equal(validA45Response(ro,200,r,rp,{},null,"option=PRINCIPAL_ONLY"),false);
 assert.equal(validA45Response(ro,200,r,rp,{},null,"targetTermVersionId="+id),false);
});
test("financial approval details remain schema-checked without changing A2 approval rules",()=>{
 const {validateApproval}=require("../../lib/admin-api/a2-validate.ts");
 for(const name of ["requestInvestmentChange.202.redemption-partial.json","requestInvestmentChange.202.rollover.json"]){
  const data=fixtures[name].response.data;assert.equal(validateApproval(data).ok,true,name);
  for(const mutate of [d=>d.details.quoteHash=32,d=>d.details.unexpected="x",d=>d.details.action="INVESTMENT_BOOK"]){const altered=structuredClone(data);mutate(altered);assert.equal(validateApproval(altered).ok,false,name)}
 }
});
test("funding release requires correct action target and documented reason",()=>{
 const r=require("../../lib/admin-api/step-up-registry.ts"); const binding=r.A45_STEP_UP_OPERATIONS.INVESTMENT_FUNDING_RELEASE;
 assert.equal(r.verifyA45Binding("INVESTMENT_FUNDING_RELEASE",{...binding,targetId:id,targetVersion:4},id,4),true);
 assert.equal(r.verifyA45Binding("INVESTMENT_FUNDING_RELEASE",{...binding,targetId:id,targetVersion:3},id,4),false);
 const valid={action:"INVESTMENT_FUNDING_RELEASE",reason:"Synthetic audit reason",reasonCode:"ACCOUNT_NOT_TRANSACTABLE"};
 assert.equal(validateA45Body("investmentChangeRequest",valid).ok,true);
 assert.equal(validateA45Body("investmentChangeRequest",{...valid,reasonCode:"INVALID"}).ok,false);
});
test("synthetic quote authority is fail-closed across record, viewer, capabilities, dependencies and policy",()=>{
 const {authorized,authorizedQuote040}=require("../../lib/admin-api/a45-policy.ts");
 const scope=structuredClone(fixtures["getCapabilities.200.json"].response.data),record=structuredClone(fixtures["getInvestment.200.partially-redeemed.json"].response.data),response=structuredClone(fixtures["getRedemptionQuote.200.repeated-partial.json"].response.data);
 const actor=scope.viewer.staffId,permissions=["investments.redemption.request"],key="INVESTMENT_REDEMPTION",rid=record.investmentId;
 // The official investment and quote examples use different approved term identities.
 // This derived test record binds to the quote; neither official fixture is changed.
 const mismatchedOfficial=structuredClone(record);record.productTermVersionId=response.quote.productTermVersionId;record.terms.productTermVersionId=response.quote.productTermVersionId;record.terms.contentHash=response.quote.termContentHash;
 const old=process.env.NODE_ENV,oldWindow=global.window;process.env.NODE_ENV="development";global.window={location:{hostname:"admin.a45.test"}};
 const check=(s=scope,r=record,q=response,perms=permissions)=>authorizedQuote040(key,s,actor,perms,r,rid,5,q);
 try{
  assert.equal(authorized(key,scope,actor,record,rid,5),false,"generic form stays denied");
  assert.equal(check(),true,"synthetic quote with aligned approved term may be reviewed");
  assert.equal(check(scope,mismatchedOfficial),false,"official record/quote term mismatch must fail closed");
  for(const change of [q=>q.policyMode="PRODUCTION",q=>q.canRequest=false,q=>q.blockers=["QUOTE_CHANGED"],q=>q.quote.investmentVersion=4,q=>q.quote.termContentHash="a".repeat(64),q=>q.quote.maturityId="00000000-0000-4000-8000-000000000001",q=>q.quote.investmentId="00000000-0000-4000-8000-000000000001",q=>q.quote.quoteHash="invalid",q=>q.requiredPermission="investments.read"]){const q=structuredClone(response);change(q);assert.equal(check(scope,record,q),false)}
  for(const change of [s=>s.viewer.staffId="00000000-0000-4000-8000-000000000001",s=>s.features.FINANCIAL_LEDGER.state="UNAVAILABLE",s=>s.actions.INVESTMENT_REDEMPTION.request=false]){const v=structuredClone(scope);change(v);assert.equal(check(v),false)}
  const blocked=structuredClone(record);blocked.availableActions[key].state="BLOCKED";assert.equal(check(scope,blocked),false);
  const mismatched=structuredClone(record);mismatched.stepUp[key].targetVersion=4;assert.equal(check(scope,mismatched),false);
  assert.equal(check(scope,record,response,[]),false);global.window.location.hostname="real.example";assert.equal(check(),false);global.window.location.hostname="admin.a45.test";process.env.NODE_ENV="production";assert.equal(check(),false);
 }finally{process.env.NODE_ENV=old;global.window=oldWindow}
});
test("synthetic rollover authority requires exact backend dependencies and target quote",()=>{
 const {authorizedQuote040}=require("../../lib/admin-api/a45-policy.ts"), scope=structuredClone(fixtures["getCapabilities.200.json"].response.data),record=structuredClone(fixtures["getInvestment.200.json"].response.data),response=structuredClone(fixtures["getRolloverQuote.200.json"].response.data),actor=scope.viewer.staffId;
 const key="INVESTMENT_ROLLOVER",maker="investments.rollover.request",checker="investments.rollover.approve";scope.permissions.push(maker);scope.actions[key]={request:true,decide:false,makerPermission:maker,checkerPermission:checker,feature:"ENABLED"};record.availableActions[key]={state:"AVAILABLE",requiredPermission:maker,checkerPermission:checker,blockers:[]};
 const prev=process.env.NODE_ENV,win=global.window;process.env.NODE_ENV="development";global.window={location:{hostname:"admin.a45.test"}};
 try{const check=q=>authorizedQuote040(key,scope,actor,[maker],record,record.investmentId,record.version,q);assert.equal(check(response),true);for(const change of [q=>q.quote.target.contentHash="x",q=>q.quote.option="OTHER",q=>q.quote.sourcePrincipalMinor="1",q=>q.policyMode="PRODUCTION",q=>q.quote.maturityId="00000000-0000-4000-8000-000000000001"]){const x=structuredClone(response);change(x);assert.equal(check(x),false)}}finally{process.env.NODE_ENV=prev;global.window=win}
});
