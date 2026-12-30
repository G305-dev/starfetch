import {isMakerDecisionMode} from "./approval-authorization";
/** Explicit 0.6.0-a6a7 maker-approval policy. No route registration or authorization grant. */
import {validateApproval} from "./a2-validate";
import {validA67Response} from "./a67-response-semantics";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
import {A7_APPROVAL_POLICIES,type A7ApprovalAction} from "./a7-approval-metadata";
export {A7_APPROVAL_POLICIES,isA7ApprovalAction} from "./a7-approval-metadata";
export type {A7ApprovalAction} from "./a7-approval-metadata";
/** Detail and every binding/permission must refer to the exact reviewed target. */
export function a7ApprovalDetailEligible(action:A7ApprovalAction,value:unknown,parentId:string,targetId:string,etag:string):boolean{
 const p=A7_APPROVAL_POLICIES[action];if(!validA67Response(p.read,200,value)||!row(value)||!row(value.data))return false;const d=value.data,v=d[p.versionField];if(!Number.isSafeInteger(v)||typeof v!=="number"||v<0||etag!==`"${v}"`||!row(d.availableActions)||!row(d.availableActions[p.actionKey]))return false;
 if(action==="NOTIFICATION_SETTINGS_CHANGE"){if(parentId!=="global"||targetId!=="global"||d.etag!==etag)return false}else if(d.id!==parentId||((action!=="NOTIFICATION_TEMPLATE_APPROVE")&&targetId!==parentId))return false;
 if(action!=="NOTIFICATION_RETRY"&&d.etag!==etag)return false;
 const a=d.availableActions[p.actionKey];if(!row(a))return false;const b=a.stepUp;if(a.state!=="AVAILABLE"||a.requiredPermission!==p.maker||a.checkerPermission!==p.checker||!Array.isArray(a.blockers)||a.blockers.length!==0||!row(b)||b.operation!==`governance.request.${action}`||b.targetType!==p.targetType||b.targetId!==targetId||b.targetVersion!==v)return false;
 if(action==="NOTIFICATION_TEMPLATE_APPROVE")return a.targetId===targetId&&Array.isArray(d.versions)&&d.versions.filter((x:unknown)=>row(x)&&x.id===targetId&&x.templateId===parentId&&x.status==="DRAFT"&&x.pendingApprovalRequestId===null&&x.approvalRequestId===null).length===1;
 if(action==="NOTIFICATION_RETRY")return d.status==="FAILED";
 if(action==="NOTIFICATION_SEND")return d.kind==="MANUAL"&&d.status==="DRAFT"&&d.pendingApprovalRequestId===null;
 if(action==="CAMPAIGN_APPROVE")return d.kind==="CAMPAIGN"&&d.status==="DRAFT"&&d.pendingApprovalRequestId===null&&row(d.availableActions.publish)&&d.availableActions.publish.state!=="AVAILABLE";
 return true;
}
export function a7ApprovalReceiptMatches(action:A7ApprovalAction,value:unknown,targetId:string,etag:string,actor:string,reason:string):boolean{
 const p=A7_APPROVAL_POLICIES[action];if(!validA67Response(p.operation,202,value)||!row(value)||!row(value.data))return false;const d=value.data;return d.action===action&&d.status==="PENDING"&&isMakerDecisionMode(d)&&d.checker===null&&row(d.maker)&&d.maker.kind==="STAFF"&&d.maker.staffId===actor&&row(d.target)&&d.target.type===p.targetType&&d.target.id===targetId&&d.target.version===Number(etag.slice(1,-1))&&d.requiredMakerPermission===p.maker&&d.requiredCheckerPermission===p.checker&&row(d.details)&&d.details.action===action;
}
/** A backend-provided approval id is a lookup hint, not proof of a replay. */
export function a7ApprovalReference(action:A7ApprovalAction,value:unknown,parentId:string,targetId:string):string|null{
 const p=A7_APPROVAL_POLICIES[action];if(!validA67Response(p.read,200,value)||!row(value)||!row(value.data))return null;const d=value.data;
 if(action==="NOTIFICATION_SETTINGS_CHANGE"){if(parentId!=="global"||targetId!=="global")return null}else if(d.id!==parentId||(action!=="NOTIFICATION_TEMPLATE_APPROVE"&&parentId!==targetId))return null;
 let candidate:unknown;
 if(action==="NOTIFICATION_TEMPLATE_APPROVE"){if(!Array.isArray(d.versions))return null;const matching=d.versions.filter((x:unknown)=>row(x)&&x.id===targetId&&x.templateId===parentId);if(matching.length!==1||!row(matching[0]))return null;candidate=matching[0].pendingApprovalRequestId??matching[0].approvalRequestId}
 else if(action==="NOTIFICATION_SEND"||action==="CAMPAIGN_APPROVE")candidate=d.pendingApprovalRequestId??d.approvalRequestId;
 else if(action==="NOTIFICATION_RETRY")candidate=d.retryApprovalId??(row(d.availableActions)&&row(d.availableActions.requestRetry)?d.availableActions.requestRetry.approvalRequestId:null);
 else candidate=row(d.availableActions)&&row(d.availableActions.requestChange)?d.availableActions.requestChange.approvalRequestId:null;
 return typeof candidate==="string"&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(candidate)?candidate:null;
}
/** Recheck action, actor, original version and reason on the signed approval read. */
export function a7ApprovalReplayCandidate(action:A7ApprovalAction,value:unknown,approvalId:string,targetId:string,etag:string,actor:string,_reason:string):boolean{
 const p=A7_APPROVAL_POLICIES[action];if(!row(value)||!row(value.data))return false;const d=value.data;return validateApproval(d).ok&&d.id===approvalId&&d.action===action&&["PENDING","APPROVED","REJECTED","CANCELLED","EXPIRED","STALE"].includes(String(d.status))&&isMakerDecisionMode(d)&&row(d.maker)&&d.maker.kind==="STAFF"&&d.maker.staffId===actor&&row(d.target)&&d.target.type===p.targetType&&d.target.id===targetId&&d.target.version===Number(etag.slice(1,-1))&&d.requiredMakerPermission===p.maker&&d.requiredCheckerPermission===p.checker&&row(d.details)&&d.details.action===action;
}
