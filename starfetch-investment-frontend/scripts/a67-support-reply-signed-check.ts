/** Revised contract template list/detail through real staff gateway with intercepted upstream. */
import {NextRequest} from "next/server";
import {GET as gatewayGET} from "../app/api/admin-gateway/[...segments]/route";
import {readFileSync} from "node:fs";
import {randomBytes} from "node:crypto";
import assert from "node:assert/strict";
import type {NotificationEventType} from "../lib/admin-api/a67-event-types";
import {validA67Response} from "../lib/admin-api/a67-response-semantics";
const fixtures:Record<string,any>=JSON.parse(readFileSync("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json","utf8")).fixtures;
const env:Record<string,string>={NODE_ENV:"development",ADMIN_STAFF_INTEGRATION_ENABLED:"approved-v1",ADMIN_RELEASE_APPROVED:"true",ADMIN_BACKEND_URL:"http://127.0.0.1:4311",ADMIN_BFF_HMAC_KEY_ID:"test",ADMIN_BFF_HMAC_SECRET:randomBytes(32).toString("base64url"),ADMIN_HOSTNAMES:"admin.a45.test",PUBLIC_HOSTNAMES:"public.a45.test",ADMIN_CLIENT_IP_TRUST:"trusted-proxy",ADMIN_CLIENT_IP_PROXY_HEADER:"x-test-address",ADMIN_CLIENT_IP_PROXY_SECRET:randomBytes(32).toString("base64url"),ADMIN_STAFF_GOVERNANCE_ENABLED:"approved-v1",ADMIN_NOTIFICATIONS_ENABLED:"approved-v1",ADMIN_CAMPAIGNS_ENABLED:"approved-v1"};
const supportEvent:NotificationEventType="SUPPORT_REPLY";
async function main(){const saved={...process.env},original=globalThis.fetch;Object.assign(process.env,env);let current:any,calls=0;globalThis.fetch=(async(url,init)=>{calls++;const h=new Headers(init?.headers);assert.equal(init?.method,"GET");assert.ok(h.get("x-sf-admin-signature"));assert.equal(h.get("cookie"),"__Host-sf_admin_session=stage0-session");assert.equal(h.has("authorization"),false);assert.match(String(url),/^http:\/\/127\.0\.0\.1:4311\/api\/v1\/admin\/notifications\/templates/);return new Response(JSON.stringify(current),{status:200,headers:{"content-type":"application/json"}})}) as typeof fetch;
 const headers=new Headers({host:"admin.a45.test","x-test-address":"203.0.113.12","x-sf-origin-verify":env.ADMIN_CLIENT_IP_PROXY_SECRET,cookie:"__Host-sf_admin_session=stage0-session"});try{
 for(const name of ["listNotificationTemplates.200","getNotificationTemplate.200"]){const f=fixtures[name],raw=new URL(f.request.path,"https://admin.a45.test"),path=raw.pathname.replace(/^\/api\/v1\/admin/,""),parts=path.slice(1).split("/");current=structuredClone(f.response);const item=name.startsWith("list")?current.data.items[0]:current.data;item.eventType=supportEvent;item.audience="INVESTOR";
  assert.equal(validA67Response(f.operationId,200,current),true);const req=new NextRequest("https://admin.a45.test/api/admin-gateway"+path,{headers});const before=calls,res=await gatewayGET(req,{params:Promise.resolve({segments:parts})});assert.equal(res.status,200,JSON.stringify(await res.clone().json()));assert.equal(calls,before+1);assert.deepEqual(await res.json(),current);assert.match(res.headers.get("cache-control")??"",/no-store/);
  item.eventType="FUTURE_UNKNOWN_EVENT";assert.equal(validA67Response(f.operationId,200,current),false);const denied=await gatewayGET(req,{params:Promise.resolve({segments:parts})});assert.equal(denied.status,502);assert.equal((await denied.json()).error.code,"INVALID_RESPONSE");
  process.env.ADMIN_NOTIFICATIONS_ENABLED="";const n=calls;assert.equal((await gatewayGET(req,{params:Promise.resolve({segments:parts})})).status,503);assert.equal(calls,n);process.env.ADMIN_NOTIFICATIONS_ENABLED="approved-v1";
  console.log(`PASS ${f.operationId}: SUPPORT_REPLY accepted; unknown event rejected; feature gate denies before upstream`);
 }
 }finally{globalThis.fetch=original;for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved)}}
main().catch(e=>{console.error(e);process.exitCode=1});
