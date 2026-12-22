/** Synthetic upstream, actual signed operational GET handler. */
import {NextRequest} from "next/server";
import {readFileSync} from "node:fs";
import {randomBytes,createHash} from "node:crypto";
import assert from "node:assert/strict";
import {handleA45OpsRead} from "../lib/admin-api/a45-070-read-bff";
import {matchA45OpsRead} from "../lib/admin-api/operations-a45-070-read";
const data:Record<string,any>=JSON.parse(readFileSync("tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json","utf8")).fixtures;
const env:Record<string,string>={NODE_ENV:"development",ADMIN_STAFF_INTEGRATION_ENABLED:"approved-v1",ADMIN_RELEASE_APPROVED:"true",ADMIN_BACKEND_URL:"http://127.0.0.1:4311",ADMIN_BFF_HMAC_KEY_ID:"test",ADMIN_BFF_HMAC_SECRET:randomBytes(32).toString("base64url"),ADMIN_HOSTNAMES:"admin.a45.test",PUBLIC_HOSTNAMES:"public.a45.test",ADMIN_CLIENT_IP_TRUST:"trusted-proxy",ADMIN_CLIENT_IP_PROXY_HEADER:"x-test-address",ADMIN_CLIENT_IP_PROXY_SECRET:randomBytes(32).toString("base64url"),ADMIN_STAFF_GOVERNANCE_ENABLED:"approved-v1",ADMIN_INVESTOR_ACCOUNTS_ENABLED:"approved-v1",ADMIN_PRODUCTS_INVESTMENTS_ENABLED:"approved-v1",ADMIN_FINANCIAL_LEDGER_ENABLED:"approved-v1"};
async function main(){const saved={...process.env},original=globalThis.fetch;Object.assign(process.env,env);delete process.env.ADMIN_A4A5_READ_ONLY_ENABLED;let current:any,calls=0;
 globalThis.fetch=(async(_url,init)=>{calls++;const h=new Headers(init?.headers);assert.equal(init?.method,"GET");assert.ok(h.get("x-sf-admin-signature"));assert.equal(h.get("x-sf-admin-client-ip"),"203.0.113.12");assert.equal(h.get("x-sf-admin-content-sha256"),createHash("sha256").update("").digest("hex"));assert.equal(h.get("cookie"),"__Host-sf_admin_session=stage0-session");assert.equal(h.has("origin"),false);return new Response(JSON.stringify(current.response),{status:current.status,headers:{"content-type":"application/json"}})}) as typeof fetch;
 const headers=new Headers({host:"admin.a45.test","x-test-address":"203.0.113.12","x-sf-origin-verify":env.ADMIN_CLIENT_IP_PROXY_SECRET,cookie:"__Host-sf_admin_session=stage0-session"});
 try{let count=0;for(const [name,outer] of Object.entries(data)){const f=outer.body;if(f.status!==200)continue;let path=f.operation.split(" ")[1];const d=f.response.data;
 path=path.replace("{batchId}",d.id??"").replace("{accountId}",d.accountId??"");const parts=path.slice(1).split("/");if(!matchA45OpsRead("GET",parts))continue;
 const query=f.request?.query??"";const request=new NextRequest("https://admin.a45.test/api/admin-gateway"+path+query,{headers});current=f;const before=calls,res=await handleA45OpsRead(request,parts);
 assert.equal(res.status,200,`${name}: ${JSON.stringify(await res.clone().json())}`);assert.equal(calls,before+1);assert.match(res.headers.get("cache-control")??"",/no-store/);count++;
 for(const flag of ["approved-v1","malformed"]){process.env.ADMIN_A4A5_READ_ONLY_ENABLED=flag;const n=calls;assert.equal((await handleA45OpsRead(request,parts)).status,503);assert.equal(calls,n)}delete process.env.ADMIN_A4A5_READ_ONLY_ENABLED;
 }
 assert.equal(count,13);console.log(`PASS — ${count} supplied success responses through signed A4/A5 0.7.0 read handler, inspection and malformed inspection closed. Synthetic upstream only.`);
 }finally{globalThis.fetch=original;for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved)}}
main().catch(e=>{console.error(e);process.exitCode=1});
