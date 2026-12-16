"use client";
import {useRef,useState} from "react";
import {A45_PATH,readA45One,serializeA45Body} from "@/lib/admin-api/a45-client";
import {proposalUI,authorizedInterestPeriod051} from "@/lib/admin-api/a45-policy";
import {validateA45Body} from "@/lib/admin-api/a45-body";
import {sha256Hex} from "@/lib/admin-api/a2-client";
import {formatMinor} from "@/lib/admin-api/a45-money";
import type {A45Resource,StepUpBinding} from "@/lib/admin-api/a45-contracts";
import type {Write45} from "@/lib/admin-api/a45-intent";
import {useViewerActor,useViewerPermissions} from "@/components/admin/live/ViewerPermissions";
import {input,secondary} from "@/components/admin/live/UI";
import {A3StepUpDialog} from "@/components/admin/a3/A3StepUpDialog";
import {useProposalScope} from "./A45Actions";
import {useA45Resource,useA45Mutation} from "./useA45";

type Period={periodId:string|null;sequence:number;periodStart:string;periodEnd:string;state:string;isFinal:boolean;grossInterestMinor:string|null;taxWithheldMinor:string|null;netInterestMinor:string|null;estimated:boolean;version:number|null;etag:string|null;availableActions:A45Resource["availableActions"]|null;stepUp:Record<string,StepUpBinding>|null;settlementJournalId:string|null;approvalRequestId:string|null};
type Schedule={investmentId:string;currency:string;frequency:string;calculationPolicyCode:string|null;dayCountConvention:string|null;roundingMode:string|null;entries:Period[]};
const action="INTEREST_PAYMENT_SETTLEMENT";
/** Backend schedule, availability and figures are authoritative; never calculate a settlement. */
export function InterestSchedule051({investmentId}:{investmentId:string}){
 const [open,setOpen]=useState(false),[reason,setReason]=useState(""),[selected,setSelected]=useState<Period|null>(null),[review,setReview]=useState<Write45|null>(null),[challenge,setChallenge]=useState(false),[notice,setNotice]=useState("");
 const actor=useViewerActor(),permissions=useViewerPermissions(),{scope}=useProposalScope(open),mutation=useA45Mutation();
 const path=A45_PATH("interestSchedule",{investmentId});const view=useA45Resource<Schedule>(proposalUI()&&open?path:null);const lock=useRef(false);
 const permitted=(p:Period)=>!!(proposalUI()&&scope&&p.periodId&&p.version&&p.etag&&p.isFinal===false&&authorizedInterestPeriod051(scope,actor,permissions,p as unknown as A45Resource,p.periodId,p.version));
 const latest=useRef({review,challenge,actor,scope,permissions,selected,phase:mutation.phase,view});latest.current={review,challenge,actor,scope,permissions,selected,phase:mutation.phase,view};
 function prepare(p:Period){if(!permitted(p)||!p.periodId||!p.version||!p.etag||review)return;try{const bodyText=serializeA45Body("interestPeriodChangeRequest",{action,reason:reason.trim()});const result=validateA45Body("interestPeriodChangeRequest",JSON.parse(bodyText));if(!result.ok)throw Error(result.problem);setSelected(p);setReview(Object.freeze({actor,operation:"interestPeriodChangeRequest",path:A45_PATH("interestPeriodChangeRequest",{periodId:p.periodId}),targetId:p.periodId,version:p.version,ifMatch:p.etag,bodyText}));setNotice("")}catch(e){setNotice(e instanceof Error?e.message:"Unable to review request.")}}
 async function confirm(token:string,digest:string){if(lock.current)return;lock.current=true;try{const frozen=review;if(!frozen||!token||!digest)return;const expected=await sha256Hex(frozen.bodyText);const fresh=await readA45One<Schedule>(path);const now=latest.current;const p=fresh.entries.find(e=>e.periodId===frozen.targetId);if(now.review!==frozen||!now.challenge||now.actor!==frozen.actor||fresh.investmentId!==investmentId||!p||p.isFinal!==false||!p.periodId||!p.version||!authorizedInterestPeriod051(now.scope,now.actor,now.permissions,p as unknown as A45Resource,p.periodId,p.version)||p.version!==frozen.version||p.etag!==frozen.ifMatch||expected!==digest||!["idle","failed","uncertain"].includes(now.phase)){setNotice("The period or authorization changed. Refresh and review again.");setChallenge(false);return}setChallenge(false);await mutation.submit(frozen,token,now.phase==="uncertain")}catch{setNotice("Could not refresh the schedule. No request was sent.");setChallenge(false)}finally{lock.current=false}}
 if(!proposalUI())return null;
 return <section className="space-y-2 rounded-md border border-star-line p-3" aria-label="Interest schedule">
   <button type="button" className={secondary} disabled={!!review} onClick={()=>setOpen(!open)}>{open?"Hide interest schedule":"View interest schedule"}</button>
   {open&&view.status==="loading"&&<p>Loading schedule…</p>}
   {open&&(view.status==="error"||view.status==="unavailable")&&<p role="alert">{view.error?.message??"Schedule unavailable."}</p>}
   {open&&view.status==="ready"&&view.value&&<>
    <p className="text-xs">{view.value.frequency} · {view.value.calculationPolicyCode??"Policy not available"} · {view.value.dayCountConvention??"Day count not available"} · {view.value.roundingMode??"Rounding not available"}</p>
    <p className="text-xs text-star-muted">Unsettled figures are backend estimates. A request requires independent verification and approval; it is not an automatic payment.</p>
    {view.value.entries.length===0?<p>No interim periods.</p>:<div className="overflow-x-auto"><table className="w-full text-left text-xs"><thead><tr><th>Period</th><th>Dates</th><th>Status</th><th>Gross</th><th>Tax</th><th>Net</th><th>Action</th></tr></thead><tbody>{view.value.entries.map(e=><tr key={e.sequence}><td>{e.sequence}</td><td>{e.periodStart} – {e.periodEnd}</td><td>{e.state}{e.estimated?" (estimate)":""}</td><td>{formatMinor(e.grossInterestMinor,view.value!.currency)}</td><td>{formatMinor(e.taxWithheldMinor,view.value!.currency)}</td><td>{formatMinor(e.netInterestMinor,view.value!.currency)}</td><td>{e.isFinal?"Settles with maturity":e.settlementJournalId?<span>Journal {e.settlementJournalId}</span>:e.approvalRequestId?<a className="underline" href={"/admin/approvals?approval="+e.approvalRequestId}>View approval</a>:permitted(e)&&!review?<button type="button" className={secondary} onClick={()=>prepare(e)}>Review period {e.sequence}</button>:<span>{e.availableActions?.[action]?.blockers?.join(", ")||"Not available"}</span>}</td></tr>)}</tbody></table></div>}
    {!review&&<label className="block text-xs">Reason for settlement request<input className={input} value={reason} onChange={e=>setReason(e.target.value)} /></label>}
    {notice&&<p role="alert">{notice}</p>}
    {review&&selected&&<div className="space-y-2"><p>Review period {selected.sequence}, version {selected.version}. Figures and availability remain subject to the backend.</p><p className="break-all text-xs">{review.bodyText}</p>
     {mutation.error&&<p role="alert">{mutation.error.message}</p>}
     {mutation.phase==="filed"&&<p role="status">Request filed for independent verification and approval. {mutation.approvalRequestId&&<a className="underline" href={"/admin/approvals?approval="+mutation.approvalRequestId}>View approval</a>}</p>}
     {mutation.phase==="uncertain"&&<p role="alert">Outcome unknown. Check approvals; retry only this exact request.</p>}
     {mutation.phase==="stale"&&<p role="alert">Period changed. Refresh before a new request.</p>}
     {["idle","failed","uncertain"].includes(mutation.phase)&&<button type="button" className={secondary} disabled={!permitted(selected)} onClick={()=>setChallenge(true)}>{mutation.phase==="uncertain"?"Retry exact request with fresh authentication":"Authenticate and request approval"}</button>}
     {!["uncertain","submitting"].includes(mutation.phase)&&<button type="button" className={secondary} onClick={()=>{setReview(null);setSelected(null);setNotice("");mutation.reset();view.retry()}}>Refresh schedule</button>}
     {challenge&&selected.stepUp?.[action]&&<A3StepUpDialog open title="Interest payment settlement" action={action} binding={selected.stepUp[action]} selectedId={review.targetId} selectedVersion={review.version} bodyText={review.bodyText} summary={[["Period",selected.sequence],["Version",review.version],["Reviewed request",review.bodyText]]} consequence="Submit for independent verification and approval. No automatic payment." onCancel={()=>setChallenge(false)} onAuthorized={o=>void confirm(o.stepUpToken,o.payloadHash)}/>}
    </div>}
   </>}
 </section>;
}
