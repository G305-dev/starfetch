import {matchesVerificationActor,matchesVerifier} from "./approval-authorization";
/** 0.5.1 verifier policy. Isolated until the 0.5.1 BFF and UI are ready.
 * The server remains authoritative; no grant or network call is made here.
 */
import { validResponseSchema051, validMoneyFlowStatusData051 } from "./a45-contract-051-validate";
import { A45_UUID } from "./operations-a45";
import { object45 } from "./a45-stage0-validate";
export const THREE_PERSON = new Set(["INVESTMENT_REDEMPTION","INVESTMENT_ROLLOVER","MATURITY_SETTLEMENT","INTEREST_PAYMENT_SETTLEMENT","TRANSACTION_REVERSE","LEDGER_ADJUSTMENT"]);
type Approval = {id:string; action:string; status:string; version:number; etag:string; target:{type:string;id:string;version?:number;staffId?:string|null}; maker:{staffId?:string|null};decisionMode?:string;authorizationMode?:string;authorizationPolicy?:string|null};
function status(envelope:unknown, approval:Approval){
 if(!object45(envelope))return null;
 const d=validMoneyFlowStatusData051(envelope)?envelope:validResponseSchema051("getMoneyFlowVerification",200,envelope)&&object45(envelope.data)?envelope.data:null;
 if(!d||!approval||!approval.maker||!approval.target||!Number.isSafeInteger(approval.target.version))return null;
 if(!THREE_PERSON.has(approval.action)||!A45_UUID.test(approval.id)||approval.status!=="PENDING"||!Number.isSafeInteger(approval.version)||approval.version<1||approval.etag!=='"'+approval.version+'"'||!A45_UUID.test(approval.maker.staffId??"")||d.required!==true||d.approvalRequestId!==approval.id||d.action!==approval.action||d.requestStatus!=="PENDING"||d.requestVersion!==approval.version||typeof d.requestPayloadHash!=="string")return null;
 return d;
}
/** Explicit verifier grant, independence and exact request/step-up binding are all required. */
export function canVerifyMoneyFlow051(envelope:unknown,approval:Approval,actor:string,permissions:readonly string[]):boolean{
 const d=status(envelope,approval);if(!d||!A45_UUID.test(actor)||!matchesVerificationActor(approval,actor)||!permissions.includes("finance.read")||!permissions.includes("money-flows.verify")||d.requiredPermission!=="money-flows.verify"||d.canVerify!==true||d.verification!==null||!Array.isArray(d.blockers)||d.blockers.length||!object45(d.stepUp))return false;
 return d.stepUp.operation==="finance.money-flow.verify"&&d.stepUp.targetType==="admin_approval_request"&&d.stepUp.targetId===approval.id&&d.stepUp.targetVersion===approval.version;
}
/** Check the independent verifier record; still requires the existing approval authorization. */
export function hasIndependentVerification051(envelope:unknown,approval:Approval,actor:string):boolean{
 const d=status(envelope,approval);if(!d||!A45_UUID.test(actor)||!matchesVerificationActor(approval,actor)||!object45(d.verification))return false;
 const v=d.verification;
 return v.outcome==="VERIFIED"&&v.approvalRequestId===approval.id&&v.action===approval.action&&v.targetType===approval.target.type&&v.targetId===approval.target.id&&v.targetVersion===approval.target.version&&v.requestPayloadHash===d.requestPayloadHash&&v.makerStaffId===approval.maker.staffId&&typeof v.verifiedByStaffId==="string"&&A45_UUID.test(v.verifiedByStaffId)&&matchesVerifier(approval,actor,v.verifiedByStaffId);
}
