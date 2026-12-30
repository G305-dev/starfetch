/** Synthetic upstream only; validates real A7 staff read handler and signing boundary. */
import {NextRequest} from "next/server";
import {GET as gatewayGET} from "../app/api/admin-gateway/[...segments]/route";
import {readFileSync} from "node:fs";
import {randomBytes,createHash} from "node:crypto";
import assert from "node:assert/strict";
import {handleA7Read} from "../lib/admin-api/a7-read-bff";
import {matchA7Read,A7_READ_OPERATIONS} from "../lib/admin-api/operations-a7-read";
const fixtures:Record<string,any>=JSON.parse(readFileSync("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json","utf8")).fixtures;
const env:Record<string,string>={NODE_ENV:"development",ADMIN_STAFF_INTEGRATION_ENABLED:"approved-v1",ADMIN_RELEASE_APPROVED:"true",ADMIN_BACKEND_URL:"http://127.0.0.1:4311",ADMIN_BFF_HMAC_KEY_ID:"test",ADMIN_BFF_HMAC_SECRET:randomBytes(32).toString("base64url"),ADMIN_HOSTNAMES:"admin.a45.test",PUBLIC_HOSTNAMES:"public.a45.test",ADMIN_CLIENT_IP_TRUST:"trusted-proxy",ADMIN_CLIENT_IP_PROXY_HEADER:"x-test-address",ADMIN_CLIENT_IP_PROXY_SECRET:randomBytes(32).toString("base64url"),ADMIN_STAFF_GOVERNANCE_ENABLED:"approved-v1",ADMIN_NOTIFICATIONS_ENABLED:"approved-v1",ADMIN_CAMPAIGNS_ENABLED:"approved-v1"};
async function main(){const saved={...process.env},original=globalThis.fetch;Object.assign(process.env,env);let current:any,calls=0;globalThis.fetch=(async(url,init)=>{calls++;const h=new Headers(init?.headers);assert.equal(init?.method,"GET");assert.ok(h.get("x-sf-admin-signature"));assert.equal(h.get("x-sf-admin-client-ip"),"203.0.113.12");assert.equal(h.get("x-sf-admin-content-sha256"),createHash("sha256").update("").digest("hex"));assert.equal(h.get("cookie"),"__Host-sf_admin_session=stage0-session");assert.equal(h.has("authorization"),false);assert.equal(h.has("origin"),false);assert.match(String(url),/^http:\/\/127\.0\.0\.1:4311\/api\/v1\/admin\//);return new Response(JSON.stringify(current.response),{status:current.status,headers:{"content-type":"application/json"}})}) as typeof fetch;
 const headers=new Headers({host:"admin.a45.test","x-test-address":"203.0.113.12","x-sf-origin-verify":env.ADMIN_CLIENT_IP_PROXY_SECRET,cookie:"__Host-sf_admin_session=stage0-session"});try{let count=0;const seen=new Set<string>();for(const [name,f] of Object.entries(fixtures)){
  if(f.status!==200||!A7_READ_OPERATIONS.some(x=>x.operationId===f.operationId))continue;
  const raw=new URL(f.request.path,"https://admin.a45.test"),path=raw.pathname.replace(/^\/api\/v1\/admin/,"");const parts=path.slice(1).split("/");assert.ok(matchA7Read("GET",parts));
  const request=new NextRequest("https://admin.a45.test/api/admin-gateway"+path+raw.search,{headers});current=f;const before=calls,res=await gatewayGET(request,{params:Promise.resolve({segments:parts})});
  assert.equal(res.status,200,`${name}: ${JSON.stringify(await res.clone().json())}`);assert.equal(calls,before+1);assert.deepEqual(await res.json(),f.response,name);assert.match(res.headers.get("cache-control")??"",/no-store/);count++;seen.add(f.operationId);console.log(`FIXTURE ${name} SIGNED_UPSTREAM ${res.status}`);
  for(const flag of ["", "false", "malformed"]){process.env.ADMIN_NOTIFICATIONS_ENABLED=flag;const n=calls;assert.equal((await handleA7Read(request,parts)).status,503);assert.equal(calls,n)}process.env.ADMIN_NOTIFICATIONS_ENABLED="approved-v1";
 }
 let errorCount=0;for(const [name,f] of Object.entries(fixtures)){
  if(f.status<400||!A7_READ_OPERATIONS.some(x=>x.operationId===f.operationId))continue;
  const raw=new URL(f.request.path,"https://admin.a45.test"),path=raw.pathname.replace(/^\/api\/v1\/admin/,""),parts=path.slice(1).split("/");
  if(!matchA7Read("GET",parts))continue;current=f;
  const before=calls,res=await gatewayGET(new NextRequest("https://admin.a45.test/api/admin-gateway"+path+raw.search,{headers}),{params:Promise.resolve({segments:parts})});
  if(calls===before){assert.equal(res.status,400,name+" rejected locally");console.log(`FIXTURE ${name} LOCAL_REJECT ${res.status}`);continue}
  assert.equal(res.status,f.status,name);assert.equal((await res.json()).error.code,f.response.error.code,name);errorCount++;console.log(`FIXTURE ${name} SIGNED_UPSTREAM ${res.status}`);
 }
 console.log(`PASS — ${errorCount} additional supplied A7 read error responses through gateway and signed upstream mock; invalid requests may be rejected locally.`);
 assert.equal(seen.size,A7_READ_OPERATIONS.length);assert.equal(A7_READ_OPERATIONS.length,14);
 assert.equal(matchA7Read("GET",["me","notifications"]),null);assert.equal(matchA7Read("POST",["notifications","inbox","x","read"]),null);
 console.log(`PASS — ${count} supplied A7 responses across ${seen.size} staff GET operations through actual gateway and signed handler. Flags and investor realm checked. Synthetic upstream only.`);
 }finally{globalThis.fetch=original;for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved)}}
main().catch(e=>{console.error(e);process.exitCode=1});
