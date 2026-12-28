"use client";
import {useEffect,useRef,useState} from "react";
import {useViewerActor,useViewerPermissions} from "@/components/admin/live/ViewerPermissions";
import {useProposalScope} from "@/components/admin/a4/A45Actions";
import {proposalUI} from "@/lib/admin-api/a45-policy";
import {A2ApiError,newIdempotencyKey,send} from "@/lib/admin-api/a2-client";
import {pendingWhtPrepare,reserveWhtPrepare} from "@/lib/admin-api/wht-prepare-intent";
import {validWhtPrepare} from "@/lib/admin-api/wht-070-contract";
import {input,secondary} from "@/components/admin/live/UI";
export type ReviewedWhtSchedule={currency:string;periodStart:string;periodEnd:string;complete:boolean;blockers:string[];liability:{identityHolds:boolean;negative:boolean};proposal:{whtPolicyCode:string;amountMinor:string;scheduleHash:string|null;allocationCount:number}|null};
export function WhtPrepareControl({schedule,policyCode,inspection,syntheticEnabled,onInvalidate}:{schedule:ReviewedWhtSchedule|null;policyCode:string;inspection:boolean;syntheticEnabled:boolean;onInvalidate:()=>void}){
 const [mounted,setMounted]=useState(false);useEffect(()=>setMounted(true),[]);const synthetic=mounted&&syntheticEnabled&&proposalUI();
 const actor=useViewerActor(),permissions=useViewerPermissions(),{scope}=useProposalScope(synthetic&&!inspection);
 const [authority,setAuthority]=useState(""),[clearing,setClearing]=useState(""),[review,setReview]=useState(false),[busy,setBusy]=useState(false),[pending,setPending]=useState(true),[notice,setNotice]=useState("");const lock=useRef(false);
 useEffect(()=>{let active=true;setPending(true);if(actor&&synthetic)pendingWhtPrepare(actor,window.sessionStorage).then(v=>{if(active)setPending(v)}).catch(()=>{if(active)setPending(true)});return()=>{active=false}},[actor,synthetic]);
 useEffect(()=>setReview(false),[schedule,policyCode,authority,clearing,actor]);
 const feature=(scope?.features as Record<string,{state?:string}>|undefined)?.FINANCIAL_LEDGER;
 const authorized=synthetic&&!inspection&&!!actor&&permissions.includes("finance.wht.prepare")&&scope?.viewer?.staffId===actor&&scope.governance==="ENABLED"&&Array.isArray(scope.permissions)&&scope.permissions.includes("finance.wht.prepare")&&feature?.state==="ENABLED";
 const p=schedule?.proposal;
 const body=p&&schedule?{currency:schedule.currency,periodStart:schedule.periodStart,periodEnd:schedule.periodEnd,whtPolicyCode:p.whtPolicyCode,authorityCode:authority,clearingAccountCode:clearing,expectedAmountMinor:p.amountMinor,expectedScheduleHash:p.scheduleHash}:null;
 const ready=!!(authorized&&!pending&&!busy&&schedule?.complete&&schedule.blockers.length===0&&schedule.liability.identityHolds&&!schedule.liability.negative&&p&&p.whtPolicyCode===policyCode&&p.allocationCount>0&&body&&validWhtPrepare(body));
 async function submit(){if(!ready||!review||!body||lock.current)return;lock.current=true;setBusy(true);setNotice("");let reservation:Awaited<ReturnType<typeof reserveWhtPrepare>>=null;
  try{const bodyText=JSON.stringify(body);reservation=await reserveWhtPrepare(actor,bodyText,window.sessionStorage,newIdempotencyKey);if(!reservation){setPending(true);setNotice("A previous request needs reconciliation. Inspect batches before continuing.");return}setPending(true);
   const result=await send<{id:string;status:string;preparedByStaffId:string}>({method:"POST",path:"/finance/wht/remittance-batches",bodyText,idempotencyKey:reservation.idempotencyKey});
   if(result.status!==201||result.data.status!=="DRAFT"||result.data.preparedByStaffId!==actor)throw new Error("The outcome could not be confirmed.");
   reservation.release();setPending(false);setReview(false);setNotice(`Draft ${result.data.id} prepared. No payment or journal was posted.`);
  }catch(e){if(reservation&&e instanceof A2ApiError&&e.status>=400&&e.status<500&&e.status!==408&&e.status!==429){reservation.release();setPending(false);setNotice(e.message+" Reload the schedule before a new request.")}else{setPending(true);setNotice("Outcome unconfirmed. Do not resubmit; inspect batches and contact support.")}}
  finally{onInvalidate();setBusy(false);lock.current=false}}
 if(!synthetic)return null;
 return <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-xs"><p className="font-bold">Prepare WHT draft — isolated synthetic testing only</p><p>Creates a draft only. It does not transfer money or post a journal. Backend permissions and release policies remain authoritative.</p>
 <label className="block">Authority code<input className={input} value={authority} disabled={busy||pending} onChange={e=>setAuthority(e.target.value)} autoComplete="off"/></label>
 <label className="block">Clearing account code<input className={input} value={clearing} disabled={busy||pending} onChange={e=>setClearing(e.target.value)} autoComplete="off"/></label>
 {pending&&<p role="alert">Preparation is locked until the previous request is reconciled, or recovery storage becomes available.</p>}
 {!authorized&&<p>Preparation is unavailable for this viewer or release state.</p>}
 {ready&&!review&&<button className={secondary} onClick={()=>setReview(true)}>Review draft preparation</button>}
 {ready&&review&&<div><p>Confirm {schedule?.periodStart}–{schedule?.periodEnd}; policy {p?.whtPolicyCode}; authority {authority}; clearing {clearing}; amount {p?.amountMinor} minor units; schedule hash {p?.scheduleHash}.</p><button className={secondary} onClick={submit}>Confirm prepare draft</button><button className={secondary} onClick={()=>setReview(false)}>Cancel</button></div>}
 {notice&&<p role="status">{notice}</p>}</div>;
}
