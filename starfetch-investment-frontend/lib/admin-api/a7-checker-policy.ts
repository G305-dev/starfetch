import {approvalAuthorization,isMakerDecisionMode,matchesDecisionActor,type ApprovalAuthorization} from "./approval-authorization";
/** A7 checker/cancel preflight. Checks are repeated by the upstream transaction. */
import {A7_APPROVAL_POLICIES,isA7ApprovalAction,type A7ApprovalAction} from "./a7-approval-metadata";
import {validateApproval} from "./a2-validate";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export type A7DecisionKind="approve"|"reject"|"cancel";
export type A7CheckedIntent={id:string;action:A7ApprovalAction;kind:A7DecisionKind;actor:string;version:number;targetType:string;targetId:string;targetVersion:number;reason:string|null;mode?:ApprovalAuthorization;maker?:string};
/** Approval of send/retry/settings remains denied pending delivery isolation. Campaign approval itself does not publish or send under the supplied contract. */
export function a7DecisionAvailable(action:A7ApprovalAction,kind:A7DecisionKind,isolated=false):boolean{return kind!=="approve"||action==="NOTIFICATION_TEMPLATE_APPROVE"||action==="CAMPAIGN_APPROVE"||isolated}
export function a7CheckerIntent(value:unknown,kind:A7DecisionKind,actor:string,permissions:readonly string[],etag:string,bodyText:string,isolated=false):A7CheckedIntent|null{
 if(!row(value)||!isA7ApprovalAction(value.action)||!validateApproval(value).ok||!uuid.test(actor)||!a7DecisionAvailable(value.action,kind,isolated))return null;const p=A7_APPROVAL_POLICIES[value.action],v=value.version;
 if(value.status!=="PENDING"||!isMakerDecisionMode(value)||value.emergency!==false||!Number.isSafeInteger(v)||typeof v!=="number"||v<1||value.etag!==etag||etag!==`"${v}"`||typeof value.expiresAt!=="string"||!Number.isFinite(Date.parse(value.expiresAt))||Date.parse(value.expiresAt)<=Date.now()||!row(value.target)||value.target.type!==p.targetType||typeof value.target.id!=="string"||(p.targetType==="notification_settings"?value.target.id!=="global":!uuid.test(value.target.id))||!Number.isSafeInteger(value.target.version)||typeof value.target.version!=="number"||value.target.version<(p.targetType==="notification_settings"?0:1)||!row(value.maker)||value.maker.kind!=="STAFF"||typeof value.maker.staffId!=="string"||!uuid.test(value.maker.staffId)||value.checker!==null||value.requiredMakerPermission!==p.maker||value.requiredCheckerPermission!==p.checker||!row(value.viewer)||!row(value.details)||value.details.action!==value.action)return null;
 if(kind==="cancel"){if(value.maker.staffId!==actor||value.viewer.canCancel!==true)return null}else{if(!matchesDecisionActor(value,actor)||!permissions.includes(p.checker)||value.viewer[kind==="approve"?"canApprove":"canReject"]!==true||!row(value.viewer.stepUp))return null;const b=value.viewer.stepUp[kind];if(!row(b)||b.operation!==`governance.${kind}`||b.targetType!=="admin_approval_request"||b.targetId!==value.id||b.targetVersion!==v)return null}
 let body:unknown;try{body=JSON.parse(bodyText||"{}")}catch{return null}if(!row(body))return null;const reason=typeof body.reason==="string"?body.reason:null;
 return {id:value.id as string,action:value.action,kind,actor,version:v,targetType:p.targetType,targetId:value.target.id,targetVersion:value.target.version,reason,mode:approvalAuthorization(value)!,maker:value.maker.staffId};
}
/** A success must be the reviewed request and the exact actor's decision. */
export function a7DecisionReceiptMatches(value:unknown,intent:A7CheckedIntent):boolean{
 if(!row(value)||!validateApproval(value).ok||value.id!==intent.id||value.action!==intent.action||value.status!==(intent.kind==="approve"?"APPROVED":intent.kind==="reject"?"REJECTED":"CANCELLED")||value.version!==intent.version+1||value.etag!==`"${intent.version+1}"`||!row(value.target)||value.target.type!==intent.targetType||value.target.id!==intent.targetId||value.target.version!==intent.targetVersion)return false;
 if(!isMakerDecisionMode(value)||approvalAuthorization(value)!==(intent.mode??"MAKER_CHECKER")||!row(value.maker)||(intent.maker!==undefined&&value.maker.staffId!==intent.maker)||(intent.kind==="cancel"&&value.maker.staffId!==intent.actor))return false;
 if(intent.kind!=="cancel"&&(!row(value.checker)||value.checker.kind!=="STAFF"||value.checker.staffId!==intent.actor||value.decisionReason!==intent.reason||typeof value.decidedAt!=="string"))return false;
 return intent.kind!=="approve"||typeof value.executedAt==="string";
}
/**
 * Permit a terminal-state replay to reach the backend idempotency ledger, never a
 * new decision. A matching terminal view is NOT proof that this key committed:
 * the signed backend must still compare key + exact body before any mutation.
 * A2 approval cancellation has no idempotency key and is intentionally excluded.
 */
export function a7CheckerReplayIntent(value:unknown,kind:A7DecisionKind,actor:string,permissions:readonly string[],etag:string,bodyText:string,isolated=false):A7CheckedIntent|null{
 if(kind==="cancel"||!row(value)||!isA7ApprovalAction(value.action)||!a7DecisionAvailable(value.action,kind,isolated)||!validateApproval(value).ok||!row(value.target)||!row(value.maker)||value.maker.kind!=="STAFF"||typeof value.maker.staffId!=="string"||!matchesDecisionActor(value,actor)||!uuid.test(actor)||!uuid.test(value.maker.staffId)||!row(value.details)||value.details.action!==value.action)return null;
 const p=A7_APPROVAL_POLICIES[value.action];if(!permissions.includes(p.checker)||value.requiredCheckerPermission!==p.checker||value.requiredMakerPermission!==p.maker||value.target.type!==p.targetType||typeof value.target.id!=="string"||(p.targetType==="notification_settings"?value.target.id!=="global":!uuid.test(value.target.id))||typeof value.target.version!=="number"||!Number.isSafeInteger(value.target.version)||value.target.version<(p.targetType==="notification_settings"?0:1)||!/^"[1-9]\d{0,8}"$/.test(etag))return null;
 let body:unknown;try{body=JSON.parse(bodyText)}catch{return null}if(!row(body))return null;
 const intent:A7CheckedIntent={id:value.id as string,action:value.action,kind,actor,version:Number(etag.slice(1,-1)),targetType:p.targetType,targetId:value.target.id,targetVersion:value.target.version,reason:typeof body.reason==="string"?body.reason:null,mode:approvalAuthorization(value)!,maker:value.maker.staffId};
 const existingReason=typeof value.decisionReason==="string"?value.decisionReason:null;
 return a7DecisionReceiptMatches(value,{...intent,reason:existingReason})?intent:null;
}
