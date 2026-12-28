/** Tests per-tab no-blind-retry reservation with synthetic input only. */
import assert from "node:assert/strict";
import {webcrypto} from "node:crypto";
import {pendingWhtPrepare,reserveWhtPrepare} from "../lib/admin-api/wht-prepare-intent";
Object.defineProperty(globalThis,"crypto",{value:webcrypto,configurable:true});
const values=new Map<string,string>();const storage={getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>{values.set(k,v)},removeItem:(k:string)=>{values.delete(k)}};
async function main(){const actor="00000000-0000-4000-8000-000000000901",random=()=>"A".repeat(43),body='{"currency":"NGN"}';assert.equal(await pendingWhtPrepare(actor,storage),false);const first=await reserveWhtPrepare(actor,body,storage,random);assert.ok(first);assert.match(first.idempotencyKey,/^[A-Za-z0-9_-]{43}$/);assert.equal(await pendingWhtPrepare(actor,storage),true);assert.equal(await reserveWhtPrepare(actor,body,storage,random),null);assert.equal(await reserveWhtPrepare(actor,body+" ",storage,random),null);assert.equal([...values.values()].some(v=>v.includes(body)||v.includes(first.idempotencyKey)),false);first.release();assert.equal(await pendingWhtPrepare(actor,storage),false);await assert.rejects(()=>reserveWhtPrepare("invalid",body,storage,random));console.log("PASS — per-actor reservation, immutable-intent hold, privacy, release and invalid-actor denial.")}
main().catch(e=>{console.error(e);process.exitCode=1});
