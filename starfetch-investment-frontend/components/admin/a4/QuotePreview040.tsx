"use client";

import {useRef,useState} from "react";
import {input,secondary} from "@/components/admin/live/UI";
import {A45_PATH,serializeA45Body} from "@/lib/admin-api/a45-client";
import {validateA45Body} from "@/lib/admin-api/a45-body";
import {authorizedQuote040} from "@/lib/admin-api/a45-policy";
import {sha256Hex} from "@/lib/admin-api/a2-client";
import {useViewerActor,useViewerPermissions} from "@/components/admin/live/ViewerPermissions";
import {A3StepUpDialog} from "@/components/admin/a3/A3StepUpDialog";
import {useProposalScope} from "./A45Actions";
import type {InvestmentDetail} from "@/lib/admin-api/a45-contracts";
import type {Write45} from "@/lib/admin-api/a45-intent";
import {formatMinor,parseAmountInput} from "@/lib/admin-api/a45-money";
import {useA45Resource,useA45Mutation} from "./useA45";
import {BlockerList45} from "./A45UI";

type QuoteResponse = {quote:Record<string,unknown>|null; blockers:string[]; canRequest:boolean; quotedAt:string; policyMode:string;consentMethods?:string[]};
type Props = {investmentId:string; version:number; currency:string;record:InvestmentDetail;onChanged:()=>void};
/** Exact quote-bound maker request. The backend remains authoritative for all figures and policy. */
export function QuotePreview040({investmentId,version,currency,record,onChanged}:Props){
  const [kind,setKind]=useState<"redemption"|"rollover">("redemption");
  const [amount,setAmount]=useState("");
  const [rolloverAmount,setRolloverAmount]=useState("");
  const [option,setOption]=useState("PRINCIPAL_ONLY");
  const [target,setTarget]=useState("");
  const [requested,setRequested]=useState<string|null>(null);
  const [notice,setNotice]=useState("");
  const [reason,setReason]=useState("");
  const [consentMethod,setConsentMethod]=useState("");
  const [consentRef,setConsentRef]=useState("");
  const [consentedAt,setConsentedAt]=useState("");
  const [review,setReview]=useState<Write45|null>(null);
  const [challenge,setChallenge]=useState(false);
  const actor=useViewerActor();const permissions=useViewerPermissions();const {scope}=useProposalScope();const mutation=useA45Mutation();
  const action=kind==="redemption"?"INVESTMENT_REDEMPTION":"INVESTMENT_ROLLOVER";
  const binding=record.stepUp?.[action];
  const locked=!!review||["submitting","uncertain","filed","stale"].includes(mutation.phase);
  const read=useA45Resource<QuoteResponse>(requested);
  const quote=read.value?.quote;
  const permitted=read.status==="ready"&&authorizedQuote040(action,scope,actor,permissions,record,investmentId,version,read.value);
  const stale=!!quote && (quote.investmentVersion!==version || quote.investmentId!==investmentId);
  const current=useRef({review,permitted,challenge,stale,canRequest:read.value?.canRequest,actor,version,etag:record.etag,quoteHash:quote?.quoteHash,phase:mutation.phase});
  current.current={review,permitted,challenge,stale,canRequest:read.value?.canRequest,actor,version,etag:record.etag,quoteHash:quote?.quoteHash,phase:mutation.phase};
  const minorFields=kind==="redemption" ? [
    ["principalMinor","Principal being redeemed"],["accruedInterestMinor","Accrued interest"],
    ["penaltyMinor","Penalty"],["taxableInterestMinor","Taxable interest"],["taxWithheldMinor","Tax withheld"],
    ["netInterestMinor","Net interest"],["netPayableMinor","Net payable"],
    ["outstandingAfterMinor","Remaining outstanding principal"],["remainingExpectedReturnMinor","Remaining expected return"],
  ] : [["sourcePrincipalMinor","Source principal"],["grossInterestMinor","Gross interest"],
    ["taxableInterestMinor","Taxable interest"],["taxWithheldMinor","Tax withheld"],
    ["netInterestMinor","Net interest"],["rolloverPrincipalMinor","Principal to roll over"],["newPrincipalMinor","New principal"],["cashCreditMinor","Cash credit"]];
  function invalidate(){if(locked)return;setRequested(null);setNotice("");setConsentMethod("");setConsentRef("");setConsentedAt("")}
  function prepare(){
    if(!permitted||read.status!=="ready"||!read.value?.canRequest||!quote||stale||!binding||locked||typeof quote.quoteHash!=="string"||!requested)return;
    try{
      const reasonText=reason.trim();let payload:Record<string,unknown>;
      if(kind==="redemption"){
        if(typeof quote.principalMinor!=="string")throw new Error("The quoted principal is missing.");
        payload={action,reason:reasonText,principalMinor:quote.principalMinor,quoteHash:quote.quoteHash};
      }else{
        const t=quote.target;
        if(!t||typeof t!=="object"||Array.isArray(t))throw new Error("An approved target term is required.");
        const targetRecord=t as Record<string,unknown>;
        if(typeof targetRecord.productTermVersionId!=="string"||typeof targetRecord.contentHash!=="string"||typeof quote.option!=="string")throw new Error("Target term content is missing.");
        if(!read.value.consentMethods?.includes(consentMethod))throw new Error("Choose a consent method offered by the backend.");
        if(quote.option==="CUSTOM_PARTIAL_PRINCIPAL" && (typeof quote.rolloverPrincipalMinor!=="string"||! /^[1-9][0-9]{0,14}$/.test(quote.rolloverPrincipalMinor)))throw new Error("The quoted rollover principal is missing.");
        payload={action,reason:reasonText,option:quote.option,targetTermVersionId:targetRecord.productTermVersionId,quoteHash:quote.quoteHash,consent:{method:consentMethod,reference:consentRef.trim(),termsContentHash:targetRecord.contentHash,consentedAt:consentedAt.trim()},...(quote.option==="CUSTOM_PARTIAL_PRINCIPAL"?{rolloverPrincipalMinor:quote.rolloverPrincipalMinor}:{})};
      }
      const bodyText=serializeA45Body("investmentChangeRequest",payload);const verdict=validateA45Body("investmentChangeRequest",JSON.parse(bodyText));
      if(!verdict.ok)throw new Error(verdict.problem);
      setReview(Object.freeze({actor,operation:"investmentChangeRequest",path:A45_PATH("investmentChangeRequest",{investmentId}),targetId:investmentId,version,ifMatch:record.etag,bodyText}));setNotice("");
    }catch(e){setNotice(e instanceof Error?e.message:"Review the quote.")}
  }
  async function confirm(token:string,digest:string){
    const frozen=review;if(!frozen||!token||!digest)return;
    const expectedHash=await sha256Hex(frozen.bodyText);const now=current.current;
    const body=JSON.parse(frozen.bodyText) as {quoteHash?:unknown};
    if(now.review!==frozen||!now.permitted||!now.challenge||now.stale||!now.canRequest||frozen.actor!==now.actor||frozen.version!==now.version||frozen.ifMatch!==now.etag||frozen.targetId!==investmentId||body.quoteHash!==now.quoteHash||expectedHash!==digest||!["idle","failed","uncertain"].includes(now.phase)){setNotice("The request changed. Refresh the record and quote.");return}
    setChallenge(false);await mutation.submit(frozen,token,now.phase==="uncertain");
  }
  function request(){
    const query=new URLSearchParams();
    if(kind==="redemption" && amount.trim()){
      const parsed=parseAmountInput(amount);if(!parsed.ok){setNotice(parsed.reason);return}
      if(parsed.minor==="0"){setNotice("Enter a positive amount.");return}query.set("principalMinor",parsed.minor);
    }
    if(kind==="rollover"){
      query.set("option",option);
      if(option==="CUSTOM_PARTIAL_PRINCIPAL"){
        const parsed=parseAmountInput(rolloverAmount);if(!parsed.ok){setNotice(parsed.reason);return}
        if(parsed.minor==="0"){setNotice("Enter a positive rollover principal.");return}query.set("rolloverPrincipalMinor",parsed.minor);
      }
      if(target.trim()){
        if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(target.trim())){setNotice("Enter a valid target term version ID.");return}
        query.set("targetTermVersionId",target.trim());
      }
    }
    const base=A45_PATH(kind==="redemption"?"redemptionQuote":"rolloverQuote",{investmentId});
    setNotice("");setRequested(base+(query.size?"?"+query.toString():""));
    if(requested===base+(query.size?"?"+query.toString():""))read.retry();
  }
  return <section className="space-y-3 rounded-md border border-star-line p-3" aria-label="Backend quote preview">
    <h4 className="font-bold">Backend quote preview</h4>
    <p className="text-xs text-star-muted">Figures are supplied by the backend. Submission creates an approval request; it does not complete the financial operation.</p>
    <fieldset disabled={locked} className="flex flex-wrap gap-2">
      <label className="text-xs">Quote type<select className={input} value={kind} onChange={e=>{setKind(e.target.value as "redemption"|"rollover");invalidate()}}><option value="redemption">Early redemption</option><option value="rollover">Rollover</option></select></label>
      {kind==="redemption" ? <label className="text-xs">Principal (blank for full)<input className={input} value={amount} onChange={e=>{setAmount(e.target.value);invalidate()}} inputMode="decimal" /></label> : <>
        <label className="text-xs">Option<select className={input} value={option} onChange={e=>{setOption(e.target.value);invalidate()}}><option value="PRINCIPAL_ONLY">Principal only</option><option value="PRINCIPAL_PLUS_NET_INTEREST">Principal plus net interest</option><option value="CUSTOM_PARTIAL_PRINCIPAL">Custom partial principal</option></select></label>
        {option==="CUSTOM_PARTIAL_PRINCIPAL"&&<label className="text-xs">Principal to roll over<input className={input} value={rolloverAmount} onChange={e=>{setRolloverAmount(e.target.value);invalidate()}} inputMode="decimal" /></label>}
        <label className="text-xs">Target term version ID (optional)<input className={input} value={target} onChange={e=>{setTarget(e.target.value);invalidate()}} maxLength={36}/></label>
      </>}
      <button type="button" className={secondary} onClick={request}>Request quote</button>
    </fieldset>
    {notice&&<p role="alert">{notice}</p>}
    {requested&&read.status==="loading"&&<p>Loading quote…</p>}
    {requested&&(read.status==="error"||read.status==="unavailable")&&<p role="alert">{read.error?.message??"Quote unavailable."}</p>}
    {requested&&read.status==="ready"&&read.value&&<>
      {stale ? <p role="alert">This quote is for another investment version. Refresh the record and request a new quote.</p> : <>
        <p className="text-xs">Quoted at {read.value.quotedAt}. {read.value.canRequest?"Request may be available, subject to independent review.":"Request blocked or unavailable."}</p>
        <BlockerList45 codes={read.value.blockers}/>
        {quote&&<dl className="grid gap-2 sm:grid-cols-2">{minorFields.map(([key,label])=><div key={key}><dt className="text-xs text-star-muted">{label}</dt><dd>{formatMinor(typeof quote[key]==="string"?quote[key] as string:null,currency)}</dd></div>)}</dl>}
        {quote&&<p className="break-all text-xs">Quote hash: {typeof quote.quoteHash==="string"?quote.quoteHash:"Not available"}</p>}
        {kind==="rollover"&&quote&&typeof quote.target==="object"&&quote.target!==null&&<p className="text-xs">Target maturity: {String((quote.target as Record<string,unknown>).newMaturityDate??"Not available")}. Target content hash: <span className="break-all">{String((quote.target as Record<string,unknown>).contentHash??"Not available")}</span></p>}
        {permitted&&read.value.canRequest&&quote&&!review&&<div className="space-y-2">
          <label className="block text-xs">Reason for independent review<input className={input} value={reason} onChange={e=>setReason(e.target.value)} /></label>
          {kind==="rollover"&&<>
            <label className="block text-xs">Recorded investor consent method<select className={input} value={consentMethod} onChange={e=>setConsentMethod(e.target.value)}><option value="">Select method</option>{(read.value.consentMethods??[]).map(m=><option key={m} value={m}>{m}</option>)}</select></label>
            <label className="block text-xs">Consent reference<input className={input} value={consentRef} onChange={e=>setConsentRef(e.target.value)} /></label>
            <label className="block text-xs">Consent time (UTC ISO 8601)<input className={input} value={consentedAt} onChange={e=>setConsentedAt(e.target.value)} placeholder="YYYY-MM-DDTHH:mm:ssZ" /></label>
          </>}
          <button type="button" className={secondary} onClick={prepare}>Review approval request</button>
        </div>}
        {review&&<div className="space-y-2"><p>Review quote {String(quote?.quoteHash??"")} for investment version {version}. An independent approver must decide.</p>
          {mutation.error&&<p role="alert">{mutation.error.message}</p>}
          {mutation.phase==="filed"&&<p role="status">Request filed for independent approval. {mutation.approvalRequestId&&<a className="underline" href={"/admin/approvals?approval="+mutation.approvalRequestId}>View approval</a>}</p>}
          {mutation.phase==="uncertain"&&<p role="alert">Outcome unknown. Check the approval list; retry only this exact request.</p>}
          {mutation.phase==="stale"&&<p role="alert">The record or quote changed. Reload before reviewing another request.</p>}
          {["idle","failed","uncertain"].includes(mutation.phase)&&<button type="button" className={secondary} disabled={!permitted} onClick={()=>setChallenge(true)}>{mutation.phase==="uncertain"?"Retry exact request with fresh authentication":"Authenticate and request approval"}</button>}
          {mutation.phase!=="uncertain"&&mutation.phase!=="submitting"&&<button type="button" className={secondary} onClick={()=>{setReview(null);setRequested(null);mutation.reset();onChanged()}}>Reload and review again</button>}
          {challenge&&binding&&<A3StepUpDialog open title={action} action={action} binding={binding} selectedId={investmentId} selectedVersion={version} bodyText={review.bodyText} summary={[["Investment",investmentId],["Version",version],["Reviewed request",review.bodyText]]} consequence="Submit a request for independent approval. No automatic rollover or payout." onCancel={()=>setChallenge(false)} onAuthorized={o=>void confirm(o.stepUpToken,o.payloadHash)} />}
        </div>}
      </>}
    </>}
  </section>;
}
