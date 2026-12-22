/** Synthetic fetch only: exercises the actual Next A6 handler and central signed client. */
import {NextRequest} from "next/server";
import {GET as gatewayGET} from "../app/api/admin-gateway/[...segments]/route";
import {readFileSync} from "node:fs";
import {randomBytes,createHash} from "node:crypto";
import assert from "node:assert/strict";
import {handleA6Read} from "../lib/admin-api/a6-read-bff";
import {matchA6ReadRoute} from "../lib/admin-api/operations-a6";
const fixtures:Record<string,any>=JSON.parse(readFileSync("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json","utf8")).fixtures;
const env:Record<string,string>={NODE_ENV:"development",ADMIN_STAFF_INTEGRATION_ENABLED:"approved-v1",ADMIN_RELEASE_APPROVED:"true",ADMIN_BACKEND_URL:"http://127.0.0.1:4311",ADMIN_BFF_HMAC_KEY_ID:"test",ADMIN_BFF_HMAC_SECRET:randomBytes(32).toString("base64url"),ADMIN_HOSTNAMES:"admin.a45.test",PUBLIC_HOSTNAMES:"public.a45.test",ADMIN_CLIENT_IP_TRUST:"trusted-proxy",ADMIN_CLIENT_IP_PROXY_HEADER:"x-test-address",ADMIN_CLIENT_IP_PROXY_SECRET:randomBytes(32).toString("base64url"),ADMIN_STAFF_GOVERNANCE_ENABLED:"approved-v1",ADMIN_INVESTOR_ACCOUNTS_ENABLED:"approved-v1",ADMIN_PRODUCTS_INVESTMENTS_ENABLED:"approved-v1",ADMIN_FINANCIAL_LEDGER_ENABLED:"approved-v1"};
async function main(){
 const saved={...process.env},original=globalThis.fetch;Object.assign(process.env,env);delete process.env.ADMIN_A4A5_READ_ONLY_ENABLED;
 let current:any,calls=0;
 globalThis.fetch=(async(url,init)=>{
  calls++;const h=new Headers(init?.headers);
  assert.equal(init?.method,"GET");assert.ok(h.get("x-sf-admin-signature"));assert.equal(h.get("x-sf-admin-client-ip"),"203.0.113.12");
  assert.equal(h.get("x-sf-admin-content-sha256"),createHash("sha256").update("").digest("hex"));
  assert.equal(h.get("cookie"),"__Host-sf_admin_session=stage0-session");assert.equal(h.has("origin"),false);
  assert.match(String(url),/^http:\/\/127\.0\.0\.1:4311\/api\/v1\/admin\//);
  return new Response(JSON.stringify(current.response),{status:current.status,headers:{"content-type":"application/json"}})
 }) as typeof fetch;
 const headers=new Headers({host:"admin.a45.test","x-test-address":"203.0.113.12","x-sf-origin-verify":env.ADMIN_CLIENT_IP_PROXY_SECRET,cookie:"__Host-sf_admin_session=stage0-session"});
 try{
  let replayed=0;
  for(const [name,f] of Object.entries(fixtures)){
   if(!["getTrialBalance","getAccountBalances","listObligations"].includes(f.operationId)||f.status!==200)continue;
   current=f;
   const raw=new URL(f.request.path,"https://admin.a45.test"),path=raw.pathname.replace(/^\/api\/v1\/admin/,"");
   const qs=f.operationId==="getTrialBalance"?"?currency=NGN":"";
   const req=new NextRequest("https://admin.a45.test/api/admin-gateway"+path+qs,{headers});
   const parts=path.slice(1).split("/");assert.ok(matchA6ReadRoute("GET",parts));
   const before=calls,res=await gatewayGET(req,{params:Promise.resolve({segments:parts})});
   assert.equal(res.status,200,`${name} ${JSON.stringify(await res.clone().json())}`);assert.equal(calls,before+1,name);assert.deepEqual(await res.json(),f.response,name);assert.match(res.headers.get("cache-control")??"",/no-store/);replayed++;console.log(`FIXTURE ${name} SIGNED_UPSTREAM ${res.status}`);
   for(const flag of ["approved-v1","malformed"]){process.env.ADMIN_A4A5_READ_ONLY_ENABLED=flag;const beforeClosed=calls,closed=await handleA6Read(req,parts);assert.equal(closed.status,503,name+" "+flag);assert.equal(calls,beforeClosed);}
   delete process.env.ADMIN_A4A5_READ_ONLY_ENABLED;
  }
  let errors=0;for(const [name,f] of Object.entries(fixtures)){
   if(f.status<400||!["getTrialBalance","getAccountBalances","listObligations"].includes(f.operationId))continue;
   const raw=new URL(f.request.path,"https://admin.a45.test"),path=raw.pathname.replace(/^\/api\/v1\/admin/,""),parts=path.slice(1).split("/");if(!matchA6ReadRoute("GET",parts))continue;
   current=f;const before=calls,res=await gatewayGET(new NextRequest("https://admin.a45.test/api/admin-gateway"+path+raw.search,{headers}),{params:Promise.resolve({segments:parts})});
   if(calls===before){assert.equal(res.status,400,name+" rejected locally");console.log(`FIXTURE ${name} LOCAL_REJECT ${res.status}`);continue}assert.equal(res.status,f.status,name);assert.equal((await res.json()).error.code,f.response.error.code,name);errors++;console.log(`FIXTURE ${name} SIGNED_UPSTREAM ${res.status}`);
  }console.log(`PASS — ${errors} additional A6 supplied error responses through actual gateway and signed upstream mock; invalid requests may be rejected locally.`);
  assert.equal(replayed,6);
  const path=["finance","trial-balance"],before=calls;
  const duplicate=new NextRequest("https://admin.a45.test/api/admin-gateway/finance/trial-balance?currency=NGN&currency=NGN",{headers});
  assert.equal((await handleA6Read(duplicate,path)).status,400);assert.equal(calls,before);
  const untrusted=new Headers(headers);untrusted.delete("x-sf-origin-verify");
  assert.equal((await handleA6Read(new NextRequest("https://admin.a45.test/api/admin-gateway/finance/trial-balance?currency=NGN",{headers:untrusted}),path)).status,503);assert.equal(calls,before);
  console.log(`PASS — ${replayed} A6 success fixtures through actual gateway and signed handler, inspection and malformed inspection closed, duplicate query and untrusted IP refused. Synthetic fetch only.`);
 }finally{globalThis.fetch=original;for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved)}
}
main().catch(e=>{console.error(e);process.exitCode=1});
