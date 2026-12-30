import {isMakerDecisionMode,matchesDecisionActor,matchesVerificationActor,matchesVerifier} from "./approval-authorization";
/**
 * Fail-closed WHT 0.7.0 maker and receipt checks. These pure helpers are not a
 * route registration or an authorization grant; the service remains authoritative.
 */
import {A45_070_SCHEMAS} from "./a45-contract-070-schema";
import {validSchema45} from "./a45-stage0-validate";
import {validOperationalRequest,validOperationalResponse,validWhtApprovalDetails070} from "./operational-contract-validate";
import {validWhtChange,isWhtAction,WHT_ACTIONS,type WhtAction} from "./wht-070-contract";
import {A45_UUID} from "./operations-a45";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const uuid=(v:unknown):v is string=>typeof v==="string"&&A45_UUID.test(v);
const version=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=1;
const stateFor:Record<WhtAction,readonly string[]>={WHT_REMITTANCE_AUTHORIZE:["DRAFT"],WHT_REMITTANCE_SETTLE:["AUTHORIZED"],WHT_REMITTANCE_CANCEL:["DRAFT","AUTHORIZED"],WHT_REMITTANCE_CORRECTION:["POSTED"]};
/** Both independently fetched capability and record responses must agree with the signed-in viewer. */
export function canRequestWhtChange070(capability:unknown,detail:unknown,actor:string,sessionPermissions:readonly string[],action:unknown):boolean{
 if(!isWhtAction(action)||!uuid(actor)||!sessionPermissions.includes("finance.wht.prepare")||!validOperationalResponse("a45","getCapabilities",200,capability)||!validOperationalResponse("a45","getWhtRemittanceBatch",200,detail)||!row(capability)||!row(detail)||!row(capability.data)||!row(detail.data))return false;
 const c=capability.data,d=detail.data,p=WHT_ACTIONS[action];
 if(!row(c.viewer)||c.viewer.staffId!==actor||c.governance!=="ENABLED"||!Array.isArray(c.permissions)||!c.permissions.includes(p.maker)||!row(c.features)||!row(c.features.FINANCIAL_LEDGER)||c.features.FINANCIAL_LEDGER.state!=="ENABLED"||!row(c.actions)||!row(c.actions[action]))return false;
 const cap=c.actions[action];if(cap.request!==true||cap.feature!=="ENABLED"||cap.makerPermission!==p.maker||cap.checkerPermission!==p.checker)return false;
 if(!uuid(d.id)||!version(d.version)||d.etag!=='"'+d.version+'"'||d.policyBasis!=="SYNTHETIC_TEST_ONLY"||d.releaseDecisionId!==null||typeof d.status!=="string"||!stateFor[action].includes(d.status)||!row(d.availableActions)||!row(d.availableActions[action])||!row(d.stepUp)||!row(d.stepUp[action]))return false;
 const a=d.availableActions[action],b=d.stepUp[action];
 return a.state==="AVAILABLE"&&a.requiredPermission===p.maker&&a.checkerPermission===p.checker&&Array.isArray(a.blockers)&&a.blockers.length===0&&a.approvalRequestId===undefined&&b.operation==="governance.request."+action&&b.targetType==="wht_remittance_batch"&&b.targetId===d.id&&b.targetVersion===d.version;
}
/** A 202 is only a pending approval and must bind the reviewed batch and submitted intent. */
export function whtChangeReceiptMatches070(response:unknown,detail:unknown,actor:string,body:unknown):boolean{
 if(!uuid(actor)||!validWhtChange(body)||!row(body)||!isWhtAction(body.action)||!validOperationalResponse("a45","requestWhtRemittanceChange",202,response)||!validOperationalResponse("a45","getWhtRemittanceBatch",200,detail)||!row(response)||!row(response.data)||!row(detail)||!row(detail.data))return false;
 const r=response.data,d=detail.data,p=WHT_ACTIONS[body.action];
 if(!row(r.target)||!row(r.maker)||!row(r.details)||!version(d.version)||!uuid(d.id)||!uuid(r.id)||r.action!==body.action||r.status!=="PENDING"||!isMakerDecisionMode(r)||r.checker!==null||r.maker.staffId!==actor||r.target.type!=="wht_remittance_batch"||r.target.id!==d.id||r.target.version!==d.version||r.requiredMakerPermission!==p.maker||r.requiredCheckerPermission!==p.checker||r.reason!==body.reason)return false;
 const x=r.details;if(x.action!==body.action||x.fromStatus!==d.status)return false;
 for(const k of ["batchReference","currency","amountMinor","allocationCount","scheduleHash","authorityCode","periodStart","periodEnd","whtPolicyCode","clearingAccountCode"])if(x[k]!==d[k])return false;
 const next=body.action==="WHT_REMITTANCE_AUTHORIZE"?"AUTHORIZED":body.action==="WHT_REMITTANCE_CANCEL"?"CANCELLED":body.action==="WHT_REMITTANCE_CORRECTION"?"CORRECTED":body.outcome;
 if(x.toStatus!==next)return false;
 if(body.reasonCode!==undefined&&x.reasonCode!==body.reasonCode)return false;
 if(body.action==="WHT_REMITTANCE_CORRECTION"&&x.journalId!==d.journalId)return false;
 if(body.action==="WHT_REMITTANCE_SETTLE"){
  if(x.outcome!==body.outcome)return false;
  if(body.outcome==="POSTED"){
   if(!row(body.evidence)||x.statementLineId!==body.evidence.statementLineId||x.valueDate!==body.evidence.valueDate||x.evidenceReference!==body.evidence.evidenceReference)return false;
  }else if(x.failureCode!==body.failureCode||x.evidenceReference!==body.evidenceReference)return false;
 }
 return true;
}

/** Whether a 0.7 WHT approval is in the contract's three-person verification set. */
export function whtRequiresIndependentVerification070(action:unknown):boolean{
 return isWhtAction(action)&&WHT_ACTIONS[action].independentVerification;
}
function verifiedStatus(response:unknown,approval:unknown):{d:Record<string,unknown>;a:Record<string,unknown>}|null{
 if(!row(response)||!row(approval))return null;
 const wrapped=validOperationalResponse("a45","getMoneyFlowVerification",200,response)&&row(response.data);
 const status=wrapped?response.data:response;
 if(!row(status)||(!wrapped&&!validSchema45(A45_070_SCHEMAS.MoneyFlowVerificationStatus,status,0,A45_070_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema45>[3]>)))return null;
 const d=status,a=approval;
 if(!whtRequiresIndependentVerification070(a.action)||!uuid(a.id)||!version(a.version)||a.etag!=='"'+a.version+'"'||a.status!=="PENDING"||!row(a.target)||!version(a.target.version)||!uuid(a.target.id)||a.target.type!=="wht_remittance_batch"||!row(a.maker)||!uuid(a.maker.staffId)||d.required!==true||d.approvalRequestId!==a.id||d.action!==a.action||d.requestStatus!=="PENDING"||d.requestVersion!==a.version||typeof d.requestPayloadHash!=="string"||!/^[a-f0-9]{64}$/.test(d.requestPayloadHash))return null;
 return {d,a};
}
/** Backend status and explicit grants must agree before offering independent verification. */
export function canVerifyWht070(response:unknown,approval:unknown,actor:string,permissions:readonly string[]):boolean{
 const x=verifiedStatus(response,approval);if(!x||!uuid(actor)||!row(x.a.maker)||!matchesVerificationActor(x.a,actor)||!permissions.includes("approvals.read")||!permissions.includes("finance.read")||!permissions.includes("money-flows.verify")||x.d.requiredPermission!=="money-flows.verify"||x.d.canVerify!==true||x.d.verification!==null||!Array.isArray(x.d.blockers)||x.d.blockers.length!==0||!row(x.d.stepUp))return false;
 const b=x.d.stepUp;return b.operation==="finance.money-flow.verify"&&b.targetType==="admin_approval_request"&&b.targetId===x.a.id&&b.targetVersion===x.a.version;
}
/** A checker may rely only on a verifier distinct from both the maker and checker. */
export function hasIndependentWhtVerification070(response:unknown,approval:unknown,checker:string):boolean{
 const x=verifiedStatus(response,approval);if(!x||!uuid(checker)||!row(x.a.maker)||!row(x.a.target)||!matchesDecisionActor(x.a,checker)||!row(x.d.verification))return false;
 const v=x.d.verification;
 return v.outcome==="VERIFIED"&&v.approvalRequestId===x.a.id&&v.action===x.a.action&&v.targetType===x.a.target.type&&v.targetId===x.a.target.id&&v.targetVersion===x.a.target.version&&v.requestPayloadHash===x.d.requestPayloadHash&&v.makerStaffId===x.a.maker.staffId&&uuid(v.verifiedByStaffId)&&matchesVerifier(x.a,checker,v.verifiedByStaffId);
}

/** Read-only policy predicate for a future WHT checker path. It does not enable decisions. */
export function canDecideWht070(capability:unknown,approval:unknown,actor:string,permissions:readonly string[],kind:"approve"|"reject",verification?:unknown):boolean{
 if(!uuid(actor)||!permissions.includes("approvals.read")||!validOperationalResponse("a45","getCapabilities",200,capability)||!row(capability)||!row(capability.data)||!row(approval)||!isWhtAction(approval.action))return false;
 const c=capability.data,a=approval,p=WHT_ACTIONS[a.action as WhtAction];
 if(!validWhtApprovalDetails070(a.details,a.action as string))return false;
 if(!permissions.includes(p.checker)||!row(c.viewer)||c.viewer.staffId!==actor||c.governance!=="ENABLED"||!Array.isArray(c.permissions)||!c.permissions.includes(p.checker)||!row(c.features)||!row(c.features.FINANCIAL_LEDGER)||c.features.FINANCIAL_LEDGER.state!=="ENABLED"||!row(c.actions)||!row(c.actions[a.action as WhtAction]))return false;
 const grant=c.actions[a.action as WhtAction];if(!row(grant))return false;if(grant.feature!=="ENABLED"||grant.decide!==true||grant.makerPermission!==p.maker||grant.checkerPermission!==p.checker)return false;
 if(!uuid(a.id)||!version(a.version)||a.etag!=='"'+a.version+'"'||a.status!=="PENDING"||!isMakerDecisionMode(a)||a.checker!==null||a.requiredMakerPermission!==p.maker||a.requiredCheckerPermission!==p.checker||!row(a.maker)||!uuid(a.maker.staffId)||!matchesDecisionActor(a,actor)||!row(a.target)||a.target.type!=="wht_remittance_batch"||!uuid(a.target.id)||!version(a.target.version)||!row(a.viewer)||!row(a.viewer.stepUp)||!row(a.viewer.stepUp[kind]))return false;
 if(a.viewer[kind==="approve"?"canApprove":"canReject"]!==true||!(a.viewer.blockedReason==null||(kind==="reject"&&a.viewer.blockedReason==="INDEPENDENT_ACTOR_REQUIRED")))return false;
 const b=a.viewer.stepUp[kind];if(b.operation!=="governance."+kind||b.targetType!=="admin_approval_request"||b.targetId!==a.id||b.targetVersion!==a.version)return false;
 if(kind==="approve"&&p.independentVerification&&(!permissions.includes("finance.read")||!hasIndependentWhtVerification070(verification,a,actor)))return false;
 return true;
}

/** Validate a 0.7 verifier receipt against the exact reviewed request and signed actor.
 * This is receipt checking only; it does not authorize or initiate a write.
 */
export function whtVerificationReceiptMatches070(response:unknown,approval:unknown,actor:string,body:unknown):boolean{
 if(!validOperationalResponse("a45","verifyMoneyFlow",201,response)||!row(response)||!row(response.data)||!row(approval)||!row(body)||!validOperationalRequest("a45","verifyMoneyFlow",body)||!isWhtAction(approval.action)||!whtRequiresIndependentVerification070(approval.action)||!uuid(actor)||!row(approval.target)||!row(approval.maker))return false;
 const v=response.data;
 return approval.status==="PENDING"&&version(approval.version)&&approval.etag==='"'+approval.version+'"'&&approval.target.type==="wht_remittance_batch"&&uuid(approval.id)&&uuid(approval.target.id)&&version(approval.target.version)&&uuid(approval.maker.staffId)&&matchesVerificationActor(approval,actor)&&body.approvalRequestId===approval.id&&typeof body.requestPayloadHash==="string"&&/^[a-f0-9]{64}$/.test(body.requestPayloadHash)&&typeof body.reason==="string"&&v.approvalRequestId===approval.id&&v.action===approval.action&&v.targetType===approval.target.type&&v.targetId===approval.target.id&&v.targetVersion===approval.target.version&&v.requestPayloadHash===body.requestPayloadHash&&v.reason===body.reason.trim()&&v.outcome==="VERIFIED"&&v.makerStaffId===approval.maker.staffId&&v.verifiedByStaffId===actor;
}
