/** Investor client transport only. Synthetic fixtures and mocked fetch; no staff credential. */
import {readFileSync} from "node:fs";import assert from "node:assert/strict";
import {setAccessToken,clearAccessToken,getInvestorNotifications,getInvestorUnreadCount,markInvestorNotificationRead,isApiError} from "../lib/api/client";
const f:Record<string,any>=JSON.parse(readFileSync("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json","utf8")).fixtures;
async function main(){const original=globalThis.fetch;const desc=Object.getOwnPropertyDescriptor(globalThis,"document");Object.defineProperty(globalThis,"document",{configurable:true,value:{cookie:"sf_csrf=investor-csrf"}});setAccessToken("synthetic-investor-token");let mode="normal",calls=0;
 globalThis.fetch=(async(url,init)=>{calls++;const u=String(url),h=new Headers(init?.headers);assert.ok(u.startsWith("/api/v1/me/notifications"));assert.equal(h.get("authorization"),"Bearer synthetic-investor-token");assert.equal(h.has("x-sf-admin-signature"),false);assert.equal(init?.credentials,"include");let fixture:any;
  if(init?.method==="POST"){assert.equal(h.get("x-csrf-token"),"investor-csrf");assert.equal(h.has("idempotency-key"),false);fixture=f["markInvestorNotificationRead.200"]}
  else if(u.includes("unread-count"))fixture=f["getInvestorUnreadCount.200"];
  else fixture=mode==="missing"?f["listInvestorNotifications.404"]:f["listInvestorNotifications.200"];
  return new Response(JSON.stringify(fixture.response),{status:fixture.status,headers:{"content-type":"application/json"}})
 }) as typeof fetch;
 try{const page=await getInvestorNotifications();assert.equal(page.items.length,1);assert.equal((await getInvestorUnreadCount()).unread,1);const id=page.items[0].id;assert.equal((await markInvestorNotificationRead(id)).read,true);assert.equal((await markInvestorNotificationRead(id)).id,id);const before=calls;await assert.rejects(()=>markInvestorNotificationRead("not-a-uuid"));await assert.rejects(()=>getInvestorNotifications(1,51));assert.equal(calls,before);mode="missing";await assert.rejects(()=>getInvestorNotifications(),e=>isApiError(e)&&e.status===404);console.log("PASS — investor list, unread count, mark-read and retry use investor bearer/CSRF only; invalid IDs and paging refused; absent feature returns 404. Synthetic fetch only.");
 }finally{clearAccessToken();globalThis.fetch=original;if(desc)Object.defineProperty(globalThis,"document",desc);else delete (globalThis as {document?:unknown}).document}}
main().catch(e=>{console.error(e);process.exitCode=1});
