import {approvalAuthorization,isMakerDecisionMode,matchesVerificationActor} from "./approval-authorization";
import {isWhtAction} from "./wht-070-contract";
import {validOperationalResponse} from "./operational-contract-validate";
/** Stage 0 success validation and financial consistency. Browser receives only declared DTOs. */
import { A45_UUID, type A45Operation, A45_CHANGE_PERMISSIONS } from "./operations-a45";
import { operationId051, validResponseSchema051 } from "./a45-contract-051-validate";
import { validSchema45, object45 as obj, type Row45 as Row } from "./a45-stage0-validate";
import { isUtcInstant as instant } from "./a45-money";
import { positiveMinor, maskedReference } from "./a45-body";
import { validateApproval } from "./a2-validate";
import { isA45StepUpAction, verifyA45Binding, A45_STEP_UP_OPERATIONS } from "./step-up-registry";
const uuid=(v:unknown):v is string=>typeof v==="string"&&A45_UUID.test(v);
const unsigned=(v:unknown)=>v==="0"||positiveMinor(v);

const version=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
function consistent(v:Row):boolean {
  if (Object.hasOwn(v,"etag") && (!version(v.version)||v.etag!=='"'+v.version+'"')) return false;
  if (obj(v.availableActions)) for (const a of Object.values(v.availableActions)) {
    if (!obj(a)||!Array.isArray(a.blockers)|| (a.state==="PENDING_APPROVAL"&&!uuid(a.approvalRequestId))) return false;
    if (a.state==="AVAILABLE"&&(a.blockers.length!==0||a.approvalRequestId!==undefined)) return false;
  }
  if (obj(v.stepUp)) for (const [k,b] of Object.entries(v.stepUp)) {
    const id=v.periodId??v.maturityId??v.itemId??v.transactionId??v.investmentId??v.productId??v.currency;
    if (!isA45StepUpAction(k)||!obj(b)||!obj(v.availableActions)||!v.availableActions[k]||
      typeof id!=="string"||!version(v.version)||!verifyA45Binding(k,b as Parameters<typeof verifyA45Binding>[1],id,v.version)) return false;
  }
  if (Array.isArray(v.items)) {
    if (!version(v.page)||v.page<1||!version(v.pageSize)||v.pageSize<1||v.pageSize>100||
        !version(v.total)||v.items.length>v.pageSize||v.items.length>v.total) return false;
    if(!v.items.every(x=>obj(x)&&consistent(x)))return false;
  }
  if(Object.hasOwn(v,"amountInvestedMinor")){
    const booked=["BOOKED","MATURED","REDEEMED","ROLLED_OVER"].includes(String(v.status));
    if(booked!==(v.amountInvestedMinor!==null) || (booked&&v.amountInvestedMinor!==v.requestedAmountMinor))return false;
    if(!booked&&(v.currentValueMinor!==null||v.totalReturnMinor!==null||v.valuationStatus!=="UNAVAILABLE"))return false;
    const successor = booked && uuid(v.rolledOverFromInvestmentId) && obj(v.rollover) && v.rollover.role==="SUCCESSOR" && v.rollover.sourceInvestmentId===v.rolledOverFromInvestmentId && v.rollover.newInvestmentId===v.investmentId;
    if(Object.hasOwn(v,"booking") && (successor ? v.booking!==null : booked!==obj(v.booking)))return false;
    if(obj(v.terms)&&(v.terms.productTermVersionId!==v.productTermVersionId||v.terms.currency!==v.currency||v.terms.version!==v.termVersion))return false;
    if(obj(v.funding)&&(v.funding.amountMinor!==v.requestedAmountMinor||v.funding.currency!==v.currency))return false;
    if(Object.hasOwn(v,"funding")&& (v.status==="FUNDED"&&(!obj(v.funding)||v.funding.status!=="ACTIVE")||booked&&(successor ? v.funding!==null : (!obj(v.funding)||v.funding.status!=="CONSUMED"))))return false;
  }
  if(Object.hasOwn(v,"settlementJournalId")&&!Object.hasOwn(v,"periodId")){
    const settled=v.status==="SETTLED";
    if(settled!==uuid(v.settlementJournalId)||settled!==instant(v.settledAt)||settled!==unsigned(v.actualReturnMinor))return false;
  }
  if(Object.hasOwn(v,"publishedTermVersionId")){
    if(v.status==="PUBLISHED"&&!uuid(v.publishedTermVersionId))return false;
    if(obj(v.terms)&&Object.hasOwn(v.terms,"draft")){
      if((v.status==="DRAFT")!==obj(v.terms.draft))return false;
      if(obj(v.terms.published)&&(v.terms.published.productTermVersionId!==v.publishedTermVersionId||v.terms.published.status!=="APPROVED"))return false;
      if(v.status==="PUBLISHED"&&!obj(v.terms.published))return false;
    }
  }
  if(Object.hasOwn(v,"transactionId")&&Object.hasOwn(v,"journalId")){
    const posted=v.status==="POSTED"||v.status==="REVERSED";
    if(posted!==uuid(v.journalId)||posted!==instant(v.occurredAt))return false;
    if(v.direction!==(v.type==="DEPOSIT"?"CREDIT":"DEBIT"))return false;
    if(Object.hasOwn(v,"settlement")&&posted&&(!obj(v.settlement)||v.settlement.outcome!=="SETTLED"))return false;
    if(Object.hasOwn(v,"journal") && (posted!==obj(v.journal)||obj(v.journal)&&v.journal.journalId!==v.journalId))return false;
    if(Object.hasOwn(v,"settlement")&&v.status==="FAILED"&&(!obj(v.settlement)||v.settlement.outcome!=="FAILED"))return false;
    if(v.settlementReferenceMasked!==null&&!maskedReference(v.settlementReferenceMasked))return false;
    if(Object.hasOwn(v,"reversal") && (v.status==="REVERSED")!==obj(v.reversal))return false;
    if(obj(v.payoutBankDetails)&&!maskedReference(v.payoutBankDetails.accountNumberMasked))return false;
    if(obj(v.settlement)&&v.settlement.referenceMasked!==null&&!maskedReference(v.settlement.referenceMasked))return false;
  }
  if(Object.hasOwn(v,"totalDebitMinor")){
    if(v.totalDebitMinor!==v.totalCreditMinor)return false;
    if(Array.isArray(v.entries)){
      if(v.entries.length!==v.entryCount||v.entries.length<2||new Set(v.entries.map(x=>x.entryId)).size!==v.entries.length||
          new Set(v.entries.map(x=>x.lineNo)).size!==v.entries.length)return false;
      const totals={DEBIT:0n,CREDIT:0n};
      for(const x of v.entries){
        if((["2010","2020"].includes(x.ledgerAccountCode))!==uuid(x.investmentAccountId))return false;
        totals[x.direction as "DEBIT"|"CREDIT"]+=BigInt(x.amountMinor);
      }
      if(totals.DEBIT!==totals.CREDIT||totals.DEBIT.toString()!==v.totalDebitMinor)return false;
    }
  }
  if(Object.hasOwn(v,"referenceMasked")&&v.referenceMasked!==null&&!maskedReference(v.referenceMasked))return false;
  if(obj(v.lines)&&(!consistent(v.lines)||v.lines.total!==v.lineCount||!(v.lines.items as Row[]).every(x=>x.currency===v.currency)))return false;
  if(Array.isArray(v.adjustments)&&(!v.adjustments.every(x=>obj(x)&&consistent(x))||new Set(v.adjustments.map(x=>x.currency)).size!==v.adjustments.length))return false;
  if(Array.isArray(v.totalsByCurrency)&&v.totalsByCurrency.some(x=>x.postedDebitMinor!==x.postedCreditMinor))return false;
  return true;
}
/** Same-actor evidence is accepted only against the signed approval, not inferred
 * from the verifier record. The ordinary distinct-actor contract is unchanged. */
function sameActorVerification(v:Row,approval:unknown):boolean {
  return obj(approval)&&validateApproval(approval).ok&&approvalAuthorization(approval)==="SUPER_ADMIN_SINGLE_ACTOR"&&
    obj(approval.maker)&&obj(approval.target)&&uuid(v.verifiedByStaffId)&&matchesVerificationActor(approval,v.verifiedByStaffId)&&
    approval.id===v.approvalRequestId&&approval.action===v.action&&approval.target.type===v.targetType&&
    approval.target.id===v.targetId&&approval.target.version===v.targetVersion&&approval.maker.staffId===v.makerStaffId;
}
export function validA45Response(op:A45Operation,status:number,envelope:unknown,params:Record<string,string>,body:Row={},ifMatch:string|null=null,rawQuery="",approvalProof?:unknown):boolean {
  if(status!==op.successStatus||!obj(envelope)||!obj(envelope.data)||!obj(envelope.meta)||
     typeof envelope.meta.requestId!=="string"||!/^[A-Za-z0-9._-]{1,100}$/.test(envelope.meta.requestId))return false;
  // WHT was added in 0.7.0; the 0.5.1 schema does not know its actions.
  // Both 0.7 WHT response types still pass the common consistency checks below.
  if((op.id==="moneyFlowVerification"||op.id==="moneyFlowVerify")&&isWhtAction(envelope.data.action)){
    const contractOperation=op.id==="moneyFlowVerify"?"verifyMoneyFlow":"getMoneyFlowVerification";
    if(!validOperationalResponse("a45",contractOperation,status,envelope))return false;
  }else if(!operationId051(op.method,op.path)||!validResponseSchema051(operationId051(op.method,op.path)!,status,envelope))return false;
  const v=envelope.data;
  if(status===202){
    const action=op.id==="financeAdjustmentRequest"?"LEDGER_ADJUSTMENT":body.action;
    const expectedId=Object.values(params)[0]??body.currency;
    const policy=A45_CHANGE_PERMISSIONS.find(p=>p.action===action)??(action==="LEDGER_ADJUSTMENT"?{maker:"finance.adjustment.request",checker:"finance.approve"}:null);
    // Never present a receipt as matching a reviewed financial quote when its
    // authorised summary names another quote, amount, target version or consent.
    if (action === "INVESTMENT_REDEMPTION" || action === "INVESTMENT_ROLLOVER") {
      if (!obj(v.details) || v.details.action !== action || v.details.quoteHash !== body.quoteHash) return false;
      if (action === "INVESTMENT_REDEMPTION" && v.details.principalMinor !== body.principalMinor) return false;
      if (action === "INVESTMENT_ROLLOVER" && (v.details.option !== body.option || (body.option === "CUSTOM_PARTIAL_PRINCIPAL" && v.details.rolloverPrincipalMinor !== body.rolloverPrincipalMinor) ||
          v.details.targetTermVersionId !== body.targetTermVersionId || !obj(v.details.consent) || !obj(body.consent) ||
          ["method", "reference", "termsContentHash", "consentedAt"].some(k => (v.details as Row).consent && ((v.details as Row).consent as Row)[k] !== (body.consent as Row)[k]))) return false;
    }
    return isA45StepUpAction(action)&&!!policy&&validateApproval(v).ok&&v.action===action&&v.status==="PENDING"&&isMakerDecisionMode(v)&&v.checker===null&&uuid(v.id)&&
      typeof body.reason==="string"&&v.reason===body.reason.trim()&&v.requiredMakerPermission===policy.maker&&v.requiredCheckerPermission===policy.checker&&v.etag==='"'+v.version+'"'&&
      obj(v.target)&&v.target.id===expectedId&&version(v.target.version)&&ifMatch==='"'+v.target.version+'"'&&v.target.type===A45_STEP_UP_OPERATIONS[action].targetType&&
      obj(v.maker)&&uuid(v.maker.staffId)&&obj(v.viewer)&&(approvalAuthorization(v)==="SUPER_ADMIN_SINGLE_ACTOR"||(v.viewer.canApprove===false&&v.viewer.canReject===false));
  }
  if (op.id === "redemptionQuote" || op.id === "rolloverQuote") {
    if (!Array.isArray(v.blockers) || typeof v.canRequest !== "boolean" ||
        (v.canRequest && (v.blockers.length !== 0 || !obj(v.quote) || typeof v.quote.quoteHash !== "string"))) return false;
    if (v.quote === null) return true;
    if (!obj(v.quote) || v.quote.investmentId !== params.investmentId) return false;
    const query = new URLSearchParams(rawQuery);
    const principal = query.get("principalMinor"), option = query.get("option"), target = query.get("targetTermVersionId"), rolloverPrincipal = query.get("rolloverPrincipalMinor");
    if (principal !== null && v.quote.principalMinor !== principal) return false;
    if (option !== null && v.quote.option !== option) return false;
    if (rolloverPrincipal !== null && v.quote.rolloverPrincipalMinor !== rolloverPrincipal) return false;
    if (target !== null && (!obj(v.quote.target) || v.quote.target.productTermVersionId !== target)) return false;
    return true;
  }
  if(op.id==="moneyFlowVerify")return v.approvalRequestId===body.approvalRequestId&&v.requestPayloadHash===body.requestPayloadHash&&v.reason===String(body.reason).trim()&&v.outcome==="VERIFIED"&&uuid(v.makerStaffId)&&uuid(v.verifiedByStaffId)&&(v.makerStaffId!==v.verifiedByStaffId||sameActorVerification(v,approvalProof));
  if(op.id==="moneyFlowVerification"){
    if(v.approvalRequestId!==params.approvalRequestId||!Array.isArray(v.blockers))return false;
    if(v.canVerify===true&&(!v.required||v.requestStatus!=="PENDING"||v.verification!==null||v.blockers.length!==0||!obj(v.stepUp)))return false;
    if(obj(v.stepUp)&&(v.stepUp.operation!=="finance.money-flow.verify"||v.stepUp.targetType!=="admin_approval_request"||v.stepUp.targetId!==v.approvalRequestId||v.stepUp.targetVersion!==v.requestVersion))return false;
    if(obj(v.verification)&&(v.verification.approvalRequestId!==v.approvalRequestId||v.verification.action!==v.action||v.verification.requestPayloadHash!==v.requestPayloadHash||(v.verification.makerStaffId===v.verification.verifiedByStaffId&&!sameActorVerification(v.verification,approvalProof))||v.canVerify===true))return false;
    return true;
  }
  if(op.id==="interestSchedule"){
    if(v.investmentId!==params.investmentId||!Array.isArray(v.entries))return false;
    if(v.frequency==="AT_MATURITY"&&v.entries.length!==0)return false;
    let previousEnd:unknown=v.startDate; const seen=new Set<string>();
    for(let i=0;i<v.entries.length;i++){
      const e=v.entries[i];if(!obj(e)||e.sequence!==i+1||typeof e.periodStart!=="string"||typeof e.periodEnd!=="string"||e.periodStart>=e.periodEnd||e.periodStart!==previousEnd)return false;
      previousEnd=e.periodEnd;
      if(e.isFinal===true){if(i!==v.entries.length-1||e.state!=="FINAL"||e.periodId!==null||e.availableActions!==null||e.stepUp!==null||e.etag!==null||e.version!==null)return false;}
      else {if(!uuid(e.periodId)||seen.has(e.periodId)||e.state==="FINAL"||!consistent(e))return false;seen.add(e.periodId);if(e.state==="SETTLED"&&(!uuid(e.settlementJournalId)||!instant(e.settledAt)||e.estimated!==false))return false;}
    }
    return v.entries.length===0||previousEnd===v.maturityDate;
  }
  if(!consistent(v)||op.params.some(k=>v[k]!==params[k]))return false;
  if(op.method==="GET")return true;
  if(op.id==="financeStatementImport")return v.status==="IMPORTED"&&v.sourceLabel===body.sourceLabel&&v.periodFrom===body.periodFrom&&v.periodTo===body.periodTo&&v.currency===body.currency&&Array.isArray(body.lines)&&v.lineCount===body.lines.length;
  if(v.status!=="DRAFT")return false;
  if(op.id==="productDraftUpdate"&&(!ifMatch||!version(v.version)||BigInt(v.version)<=BigInt(ifMatch.slice(1,-1))))return false;
  if(obj(body.terms)){
    if(!obj(v.terms)||!obj(v.terms.draft))return false;
    const t=v.terms.draft;
    for(const [k,x] of Object.entries(body.terms)) if(JSON.stringify(t[k])!==JSON.stringify(x))return false;
  }
  for(const k of ["name","solutionCode","accountId","productId","productTermVersionId","requestedAmountMinor","amountMinor","type","currency","note"]){
    if(body[k]!==undefined&&v[k]!==body[k])return false;
  }
  return true;
}
