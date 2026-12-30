"use client";
import {useEffect,useRef,useState} from "react";
import {button,input,secondary} from "@/components/admin/prepared/UI";
import {A3StepUpDialog} from "@/components/admin/a3/A3StepUpDialog";
import {useA45Mutation} from "@/components/admin/a4/useA45";
import {A45_PATH,serializeA45Body} from "@/lib/admin-api/a45-client";
import {sha256Hex} from "@/lib/admin-api/a2-client";
import {isWhtAction} from "@/lib/admin-api/wht-070-contract";
import {canVerifyWht070} from "@/lib/admin-api/wht-change-policy-070";
import {canVerifyMoneyFlow051} from "@/lib/admin-api/money-flow-051-policy";
import {validateA45Body} from "@/lib/admin-api/a45-body";
import type {ApprovalView} from "@/lib/admin-api/a2-contracts";
import type {A3StepUpBinding} from "@/lib/admin-api/operations-a3";
import type {Write45} from "@/lib/admin-api/a45-intent";

type Status={approvalRequestId:string;requestPayloadHash:string;requestVersion:number;required:boolean;canVerify:boolean;blockers:string[];verification:{verifiedByStaffId:string;verifiedAt:string}|null;stepUp:A3StepUpBinding|null};
/** Independent verification records what was reviewed; it never approves or moves money. */
export function MoneyFlowVerification051({approval,actor,permissions,status,onChanged}:{approval:ApprovalView;actor:string;permissions:readonly string[];status:Status;onChanged:()=>void}){
 const [reason,setReason]=useState("");const [review,setReview]=useState<Write45|null>(null);const [challenge,setChallenge]=useState(false);
 const singleActor=approval.decisionMode==="SUPER_ADMIN_SINGLE_ACTOR";
 const mutation=useA45Mutation();const permitted=isWhtAction(approval.action)?canVerifyWht070(status,approval,actor,permissions):canVerifyMoneyFlow051(status,approval,actor,permissions);
 const current=useRef({approval,actor,status,permitted,review,challenge,phase:mutation.phase});current.current={approval,actor,status,permitted,review,challenge,phase:mutation.phase};
 const binding=status.stepUp;
 useEffect(()=>{if(mutation.phase==="applied")onChanged();},[mutation.phase,onChanged]);
 function prepare(){
  if(!permitted||!binding||mutation.phase!=="idle")return;
  const body={approvalRequestId:approval.id,requestPayloadHash:status.requestPayloadHash,reason:reason.trim()};
  if(!validateA45Body("moneyFlowVerify",body).ok)return;
  const bodyText=serializeA45Body("moneyFlowVerify",body);
  setReview(Object.freeze({actor,operation:"moneyFlowVerify",path:A45_PATH("moneyFlowVerify"),targetId:approval.id,version:approval.version,ifMatch:null,bodyText}));
 }
 async function confirm(token:string,digest:string){
  const frozen=review;if(!frozen)return;const calculated=await sha256Hex(frozen.bodyText);const now=current.current;
  if(!token||digest!==calculated||now.review!==frozen||!now.challenge||!now.permitted||now.actor!==frozen.actor||now.approval.id!==frozen.targetId||now.approval.version!==frozen.version||now.status.requestPayloadHash!==(JSON.parse(frozen.bodyText) as {requestPayloadHash:string}).requestPayloadHash||now.phase!=="idle")return;
  setChallenge(false);await mutation.submit(frozen,token,false);
 }
 return <section className="mt-4 space-y-2 rounded-lg border border-star-line p-3" aria-label="Independent verification">
  <h3 className="font-bold">{singleActor?"Single-actor verification":isWhtAction(approval.action)?"Independent verification status":"Independent verification"}</h3>
  {isWhtAction(approval.action)&&<p>Backend verification eligibility: {status.canVerify?"eligible":"not eligible"}.</p>}
  <p className="text-xs">A verifier must review figures and evidence before a different approver decides. Verification does not move money.</p>
  {status.verification?<p>Verified by staff {status.verification.verifiedByStaffId} at {status.verification.verifiedAt}.</p>:<p>Not yet verified.</p>}
  {status.blockers.length>0&&<p className="text-xs">Blocked: {status.blockers.join(", ")}</p>}
  {permitted&&!review&&<><label className="block text-xs">{singleActor?"What evidence did you check?":"What did you independently check?"}<input className={input} value={reason} onChange={e=>setReason(e.target.value)} maxLength={2000}/></label><button type="button" className={secondary} disabled={reason.trim().length<8} onClick={prepare}>Review verification</button></>}
  {review&&<><p className="break-all text-xs">Request hash: {status.requestPayloadHash}</p><p className="text-xs">Reason: {JSON.parse(review.bodyText).reason}</p>
   {mutation.error&&<p role="alert">{mutation.error.message}</p>}
   {mutation.phase==="uncertain"&&<p role="alert">Outcome unknown. Do not submit another verification; reload and check the verification record.</p>}
   {mutation.phase==="stale"&&<p role="alert">The request changed. Reload before reviewing again.</p>}
   {mutation.phase==="applied"&&<p role="status">Verification recorded. Reloading the request.</p>}
   {mutation.phase==="idle"&&<><button type="button" className={button} disabled={!permitted} onClick={()=>setChallenge(true)}>Authenticate and verify</button><button type="button" className={secondary} onClick={()=>setReview(null)}>Cancel review</button></>}
  </>}
  {challenge&&binding&&review&&<A3StepUpDialog open title="Verify money flow" action="MONEY_FLOW_VERIFY" binding={binding} selectedId={approval.id} selectedVersion={approval.version} bodyText={review.bodyText} summary={[["Approval request",approval.id],["Version",approval.version],["Request hash",status.requestPayloadHash]]} consequence={singleActor?"Record your verification. Approval is a separate, step-up protected decision.":"Record your independent review. A different eligible person must approve."} onCancel={()=>setChallenge(false)} onAuthorized={o=>void confirm(o.stepUpToken,o.payloadHash)}/>}
 </section>;
}
