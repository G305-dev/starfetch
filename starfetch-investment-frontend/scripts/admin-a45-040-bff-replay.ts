/** Targeted 0.5.1 fixture replay: synthetic upstream, real signed BFF. */
import {NextRequest} from "next/server";
import {readFileSync} from "node:fs";
import {randomBytes,createHash} from "node:crypto";
import {handleA45Request} from "../lib/admin-api/a45-bff";
import {handleA2Request} from "../lib/admin-api/a2-bff";
import {A45_OPERATIONS} from "../lib/admin-api/operations-a45";
const fixtures=Object.entries<any>(JSON.parse(readFileSync("tests/a45/contract-051/ADMIN_A4_A5_FIXTURES_0.5.1.json","utf8")).fixtures).map(([file,v])=>({file:file+".json",...v}));
const env:Record<string,string>={NODE_ENV:"development",ADMIN_STAFF_INTEGRATION_ENABLED:"approved-v1",ADMIN_RELEASE_APPROVED:"true",ADMIN_BACKEND_URL:"http://127.0.0.1:4311",ADMIN_BFF_HMAC_KEY_ID:"test",ADMIN_BFF_HMAC_SECRET:randomBytes(32).toString("base64url"),ADMIN_HOSTNAMES:"admin.a45.test",PUBLIC_HOSTNAMES:"public.a45.test",ADMIN_CLIENT_IP_TRUST:"trusted-proxy",ADMIN_CLIENT_IP_PROXY_HEADER:"x-test-address",ADMIN_CLIENT_IP_PROXY_SECRET:randomBytes(32).toString("base64url"),ADMIN_STAFF_GOVERNANCE_ENABLED:"approved-v1",ADMIN_INVESTOR_ACCOUNTS_ENABLED:"approved-v1",ADMIN_PRODUCTS_INVESTMENTS_ENABLED:"approved-v1",ADMIN_FINANCIAL_LEDGER_ENABLED:"approved-v1"};
async function main(){
 const saved={...process.env};Object.assign(process.env,env);const original=globalThis.fetch;let selected:any,calls=0;
 globalThis.fetch=(async(_url,init)=>{
  calls++;const h=new Headers(init?.headers), body=String(init?.body??"");
  if (!h.get("x-sf-admin-signature") || h.get("x-sf-admin-client-ip")!=="203.0.113.12" ||
      h.get("x-sf-admin-content-sha256")!==createHash("sha256").update(body).digest("hex") ||
      h.get("cookie")!=="__Host-sf_admin_session=stage0-session" || h.has("origin")) throw new Error("signed upstream invariant violated");
  const path=new URL(String(_url)).pathname;
  if(init?.method==="GET"&&selected?.operation==="POST /money-flow-verifications"&&/\/money-flow-verifications\/[a-f0-9-]{36}$/i.test(path)){
   const approvalId=path.split("/").pop();
   return new Response(JSON.stringify({data:{approvalRequestId:approvalId,action:"INVESTMENT_REDEMPTION"},meta:{requestId:"synthetic-preflight"}}),{status:200,headers:{"content-type":"application/json"}});
  }
  return new Response(JSON.stringify(selected.response),{status:selected.status,headers:{"content-type":"application/json"}})
 }) as typeof fetch;
 const pass:string[]=[],failed:string[]=[],skipped:string[]=[];
 try{for(const f of fixtures){try{
  const [method,path]=f.operation.split(" "),isCaps=path==="/governance/capabilities";
  const op=A45_OPERATIONS.find(x=>x.method===method&&x.path===path);
  if(!op&&!isCaps){skipped.push(f.file+": no route");continue}
  const reference=fixtures.find(x=>x.operation===f.operation&&x.status<300);
  const sample=f.status<300?f:reference; if(!sample){skipped.push(f.file+": no success sample");continue}
  const data=sample.response.data,req=f.request??reference?.request??{},body=req.body;
  const params=Object.fromEntries((op?.params??[]).map(k=>[k,data.target?.id??data.quote?.[k]??data[k]]));
  if(Object.values(params).some(x=>typeof x!=="string")){skipped.push(f.file+": no target fixture");continue}
  const route=path.replace(/\{(\w+)\}/g,(_:string,k:string)=>params[k] as string);
  const headers=new Headers({host:"admin.a45.test",origin:"https://admin.a45.test","sec-fetch-site":"same-origin","x-test-address":"203.0.113.12","x-sf-origin-verify":env.ADMIN_CLIENT_IP_PROXY_SECRET,cookie:"__Host-sf_admin_session=stage0-session; __Host-sf_admin_csrf=stage0-csrf","content-type":"application/json"});
  if(op?.csrf)headers.set("x-csrf-token","stage0-csrf");if(op?.idempotency==="required")headers.set("idempotency-key","synthetic-idem-key-000001");
  if(op?.ifMatch==="required")headers.set("if-match",req.headers?.["If-Match"]??'"1"');if(op?.stepUp)headers.set("x-sf-step-up","synthetic-test-step-up");
  const query=new URLSearchParams();if(method==="GET"&&data?.quote)for(const k of op?.query??[]){const value=k==="targetTermVersionId"?data.quote.target?.productTermVersionId:data.quote[k];if(typeof value==="string")query.set(k,value);}
  const request=new NextRequest("https://admin.a45.test/api/admin-gateway"+route+(query.size?"?"+query.toString():""),{method,headers,...(method==="GET"?{}:{body:JSON.stringify(body)})});
  selected=f;const before=calls;const response=isCaps?await handleA2Request(request,{operation:"capabilities"},["governance","capabilities"]):await handleA45Request(request,{gate:op!.gate,operation:op!.id,path:params as Record<string,string>},route.slice(1).split("/"));
  if(response.status!==f.status||calls!==before+1+(op?.id==="moneyFlowVerify"?1:0)){failed.push(`${f.file}: expected ${f.status} got ${response.status}; upstream calls ${calls-before}; ${JSON.stringify(await response.json())}`);continue}
  const out=await response.json();if(f.status>=400&&out.error?.code!==f.response.error.code){failed.push(`${f.file}: wrong error code ${out.error?.code}`);continue}
  if (f.file === "updateProductDraft.200.json") {
    const missing=new Headers(headers);missing.delete("idempotency-key");const beforeMissing=calls;
    const noKey=new NextRequest("https://admin.a45.test/api/admin-gateway"+route,{method,headers:missing,body:JSON.stringify(body)});
    const denial=await handleA45Request(noKey,{gate:op!.gate,operation:op!.id,path:params as Record<string,string>},route.slice(1).split("/"));
    if(denial.status!==400 || calls!==beforeMissing){failed.push(`${f.file}: missing idempotency was not refused before upstream`);continue}
  }
  pass.push(f.file);
 }catch(e){failed.push(f.file+": "+String(e))}}
 console.log(JSON.stringify({total:fixtures.length,pass:pass.length,fail:failed.length,skippedCount:skipped.length,failed,skipped},null,2));if(failed.length||skipped.length)process.exitCode=1;
 }finally{globalThis.fetch=original;for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved)}
}
main().catch(e=>{console.error(e);process.exitCode=1});
