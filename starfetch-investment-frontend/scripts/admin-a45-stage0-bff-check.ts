/** 0.5.1 fixture replay through the real BFF, with retained security negatives. */
import {NextRequest} from "next/server";
import {readFileSync} from "node:fs";
import {createHash,randomBytes} from "node:crypto";
import {strict as assert} from "node:assert";
import {handleA45Request} from "../lib/admin-api/a45-bff";
import {A45_OPERATIONS,A45_UUID} from "../lib/admin-api/operations-a45";
import {validateStepUpBinding} from "../lib/admin-api/step-up-registry";
const fixtures=Object.entries<any>(JSON.parse(readFileSync("tests/a45/contract-051/ADMIN_A4_A5_FIXTURES_0.5.1.json","utf8")).fixtures).map(([file,v])=>({file:file+".json",...v}));
const env:Record<string,string>={
 NODE_ENV:"development", ADMIN_STAFF_INTEGRATION_ENABLED:"approved-v1", ADMIN_RELEASE_APPROVED:"true",
 ADMIN_BACKEND_URL:"http://127.0.0.1:4311", ADMIN_BFF_HMAC_KEY_ID:"stage0-test",
 ADMIN_BFF_HMAC_SECRET:randomBytes(32).toString("base64url"), ADMIN_HOSTNAMES:"admin.a45.test",
 PUBLIC_HOSTNAMES:"public.a45.test", ADMIN_CLIENT_IP_TRUST:"trusted-proxy",
 ADMIN_CLIENT_IP_PROXY_HEADER:"x-test-address",ADMIN_CLIENT_IP_PROXY_SECRET:randomBytes(32).toString("base64url"),
 ADMIN_STAFF_GOVERNANCE_ENABLED:"approved-v1",ADMIN_INVESTOR_ACCOUNTS_ENABLED:"approved-v1",
 ADMIN_PRODUCTS_INVESTMENTS_ENABLED:"approved-v1",ADMIN_FINANCIAL_LEDGER_ENABLED:"approved-v1"
};
const cookie="__Host-sf_admin_session=stage0-session; __Host-sf_admin_csrf=stage0-csrf; investor=ignored";
const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
async function main(){
 const saved={...process.env}; Object.assign(process.env,env);
 const realFetch=globalThis.fetch;
 let selected:any,seen:Headers|undefined,seenBody="",seenPath="",calls=0;
 globalThis.fetch=(async(url:RequestInfo|URL,init?:RequestInit)=>{
  ++calls;seen=new Headers(init?.headers);seenBody=String(init?.body??"");seenPath=new URL(String(url)).pathname;
  assert.equal(seen.get("x-sf-admin-content-sha256"),hash(seenBody));
  assert.equal(seen.get("x-sf-admin-client-ip"),"203.0.113.12");
  assert.ok(seen.get("x-sf-admin-signature"));
  assert.equal(seen.get("cookie"),"__Host-sf_admin_session=stage0-session");
  assert.equal(seen.get("origin"),null);
  assert.equal(seen.get("x-sf-origin-verify"),null);
  // The BFF now performs an authoritative signed verification-status lookup before verification.
  // This is synthetic non-WHT classification data; the original fixture response
  // and all its status/body/header assertions remain unchanged.
  if(init?.method==="GET"&&selected?.operation==="POST /money-flow-verifications"&&/\/money-flow-verifications\/[a-f0-9-]{36}$/i.test(seenPath)){
   const approvalId=seenPath.split("/").pop();
   return new Response(JSON.stringify({data:{approvalRequestId:approvalId,action:"INVESTMENT_REDEMPTION"},meta:{requestId:"synthetic-preflight"}}),{status:200,headers:{"content-type":"application/json"}});
  }
  return new Response(JSON.stringify(selected.response),{status:selected.status,headers:{"content-type":"application/json","set-cookie":"investor=never-relay; Path=/; Secure"}});
 }) as typeof fetch;
 const requestFor=(f:any,patch:Record<string,string|null>={},bodyOverride?:any)=>{
  const [method,path]=f.operation.split(" ");
  const op=A45_OPERATIONS.find(x=>x.method===method&&x.path===path)!;
  const reference=fixtures.find(x=>x.operation===f.operation&&x.status<300)!;
  const body=bodyOverride??f.request?.body??reference.request?.body;
  const data=f.status<300?f.response.data:reference.response.data;
  const params=Object.fromEntries(op.params.map(k=>[k,data?.target?.id??data?.quote?.[k]??data?.[k]]));
  const routePath=path.replace(/\{(\w+)\}/g,(_:string,k:string)=>params[k]);
  for(const v of Object.values(params))assert.ok(A45_UUID.test(String(v)));
  const headers=new Headers({host:"admin.a45.test",origin:"https://admin.a45.test","sec-fetch-site":"same-origin","x-test-address":"203.0.113.12","x-sf-origin-verify":env.ADMIN_CLIENT_IP_PROXY_SECRET,cookie,"content-type":"application/json"});
  if(op.csrf)headers.set("x-csrf-token","stage0-csrf");
  if(op.idempotency==="required")headers.set("idempotency-key","stage0-test-idempotency-000001");
  if(op.ifMatch==="required")headers.set("if-match",f.request?.headers?.["If-Match"]??reference.request?.headers?.["If-Match"]??'"1"');
  if(op.stepUp)headers.set("x-sf-step-up","stage0-test-step-up");
  for(const [k,v] of Object.entries(patch))v===null?headers.delete(k):headers.set(k,v);
  const query=new URLSearchParams();if(method==="GET"&&data?.quote)for(const k of op.query){const value=k==="targetTermVersionId"?data.quote.target?.productTermVersionId:data.quote[k];if(typeof value==="string")query.set(k,value);}
  const req=new NextRequest("https://admin.a45.test/api/admin-gateway"+routePath+(query.size?"?"+query.toString():""),{method,headers,...(op.method==="GET"?{}:{body:JSON.stringify(body)})});
  return {run:()=>handleA45Request(req,{gate:op.gate,operation:op.id,path:params},routePath.slice(1).split("/")),op,body,routePath};
 };
 try{
  for(const f of fixtures){
   if(f.operation.endsWith("/governance/capabilities"))continue; // covered by the A2 pipeline and 0.5.1 replay
   selected=f;const before=calls;const q=requestFor(f);const res=await q.run();
   assert.equal(res.status,f.status,f.file+" "+JSON.stringify(await res.clone().json()));
   if(f.file==="getInvestment.200.partially-redeemed.json"){
    selected=structuredClone(f);selected.response.data.funding.amountMinor="25000000";
    const bad=await requestFor(f).run();assert.equal(bad.status,502,"previous inconsistent response rejected");selected=f;
   }
   assert.equal(calls,before+(f.file==="getInvestment.200.partially-redeemed.json"?2:1)+(q.op.id==="moneyFlowVerify"?1:0),f.file);
   assert.equal(seenPath,"/api/v1/admin"+q.routePath,f.file);
   assert.equal(!!seen?.get("idempotency-key"),q.op.idempotency==="required",f.file);
   assert.equal(!!seen?.get("if-match"),q.op.ifMatch==="required",f.file);
   assert.equal(!!seen?.get("x-sf-step-up"),q.op.stepUp,f.file);
   assert.equal(seenBody,q.op.method==="GET"?"":JSON.stringify(q.body),f.file);
   assert.equal(res.headers.has("set-cookie"),false);
   if(q.op.method==="GET")assert.equal(seen?.get("x-sf-admin-activity"),"passive");
   if(f.status===202)assert.deepEqual(Object.keys((await res.json()).data).sort(),["action","id","makerStaffId","status"]);
  }
  console.log("PASS — "+fixtures.filter(f=>!f.operation.endsWith("/governance/capabilities")).length+" A4/A5 official fixture responses replayed through the signed BFF; corrected partial-redemption fixture accepted and inconsistent response rejected (capabilities separately checked by A2 and 0.5.1 replay).");
  const sample=fixtures.find(f=>f.file==="requestTransactionChange.202.settle.json")!;
  selected=sample;
  for(const [headers,status] of [
   [{"host":"public.a45.test"},404],
   [{"x-sf-origin-verify":null},503],
   [{"origin":"https://other.test"},403],
   [{"x-csrf-token":null},403],
   [{"cookie":null},403],
   [{"idempotency-key":null},400],
   [{"if-match":null},428],
   [{"x-sf-step-up":null},403],
  ] as [Record<string,string|null>,number][]){
   const before=calls;const res=await requestFor(sample,headers).run();assert.equal(res.status,status,JSON.stringify(headers));assert.equal(calls,before);
  }
  const before=calls;
  const payload=structuredClone(sample.request.body);payload.evidence.counterpartyMatchesVerifiedBankRecord=false;
  assert.equal((await requestFor(sample,{},payload).run()).status,400);assert.equal(calls,before);
  process.env.ADMIN_FINANCIAL_LEDGER_ENABLED="";
  assert.equal((await requestFor(sample).run()).status,503);
  const funding=fixtures.find(f=>f.file==="requestInvestmentChange.202.json")!;
  assert.equal((await requestFor(funding,{}, {action:"INVESTMENT_FUNDING_VERIFY",reason:"Synthetic contract replay"}).run()).status,503);
  assert.equal(calls,before);
  process.env.ADMIN_FINANCIAL_LEDGER_ENABLED="approved-v1";process.env.ADMIN_STAFF_GOVERNANCE_ENABLED="";
  assert.equal((await requestFor(sample).run()).status,503);assert.equal(calls,before);
  process.env.ADMIN_STAFF_GOVERNANCE_ENABLED="approved-v1";process.env.ADMIN_INVESTOR_ACCOUNTS_ENABLED="";
  assert.equal((await requestFor(sample).run()).status,503);assert.equal(calls,before);
  process.env.ADMIN_INVESTOR_ACCOUNTS_ENABLED="approved-v1";Object.assign(process.env,{NODE_ENV:"production"});
  assert.equal((await requestFor(sample).run()).status,503);assert.equal(calls,before);
  // Inspection mode is deliberately exercised WITH both full flags still set.
  Object.assign(process.env,{NODE_ENV:"development",ADMIN_A4A5_READ_ONLY_ENABLED:"approved-v1"});
  const allowed=new Set(["products","product","investments","investment","maturities","maturity",
    "transactions","transaction","financeSummary","financeLedger","financeJournal","financeStatements","financeStatement","financeReconciliation","financeReconciliationItem"]);
  for(const op of A45_OPERATIONS){
   const f=fixtures.find(x=>x.operation===op.method+" "+op.path&&x.status<300);
   assert.ok(f,op.id);selected=f;const n=calls;
   const res=await requestFor(f).run();
   assert.equal(res.status,allowed.has(op.id)?f.status:503,op.id);
   assert.equal(calls,n+(allowed.has(op.id)?1:0),op.id+" forwarding");
  }
  process.env.ADMIN_A4A5_READ_ONLY_ENABLED="true";
  selected=fixtures.find(f=>f.operation==="GET /products"&&f.status===200)!;
  const n=calls;assert.equal((await requestFor(selected).run()).status,503);assert.equal(calls,n);
  delete process.env.ADMIN_A4A5_READ_ONLY_ENABLED;
  console.log("PASS — inspection allowlist through BFF, no quote or mutation forwarded, malformed setting fails closed.");
  assert.ok(validateStepUpBinding({operation:"governance.request.LEDGER_ADJUSTMENT",targetType:"ledger_currency",targetId:"NGN",targetVersion:0,payloadHash:"a".repeat(64)}).ok);
  console.log("PASS — host, trusted IP, origin, CSRF, credential, required headers, attestation, A2/A3/A5 gates and production-write denial; NGN version-zero binding.");
 }finally{
  globalThis.fetch=realFetch;
  for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];
  Object.assign(process.env,saved);
 }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
