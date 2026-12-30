import {approvalAuthorization,isMakerDecisionMode,matchesDecisionActor,type ApprovalAuthorization} from "./approval-authorization";
/** Isolated checker preflight: the upstream transaction remains authoritative. */
import {isA89ApprovalAction,validA89ApprovalDetail,validA89ApprovalDetails} from './a89-step-up-policy';
import {validateApproval} from './a2-validate';
import {isUtcInstant} from './a45-money';
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const policies:Record<string,{maker:string;checker:string;target:string;section?:string}>={
 DOCUMENT_DOWNLOAD:{maker:'documents.download.request',checker:'documents.download.approve',target:'document_download_request'},
 REPORT_EXPORT:{maker:'reports.export.request',checker:'reports.export.approve',target:'report_export_job'},
 AUDIT_EXPORT:{maker:'audit.export.request',checker:'audit.export.approve',target:'report_export_job'},
 SETTINGS_GENERAL_CHANGE:{maker:'settings.general.manage',checker:'settings.change.approve',target:'admin_settings',section:'general'},
 SETTINGS_SECURITY_CHANGE:{maker:'settings.security.manage',checker:'settings.change.approve',target:'admin_settings',section:'security'},
};
export type A89DecisionKind='approve'|'reject'|'cancel';
export type A89CheckedIntent={id:string;action:string;kind:A89DecisionKind;actor:string;version:number;targetType:string;targetId:string;targetVersion:number;maker:string;reason:string|null;replay:boolean;mode?:ApprovalAuthorization};
/** Never trust browser role names or the list response. */
export function a89CheckerIntent(value:unknown,kind:A89DecisionKind,actor:string,permissions:readonly string[],etag:string,bodyText:string):A89CheckedIntent|null{
 if(!row(value)||!isA89ApprovalAction(value.action)||!validA89ApprovalDetail(value)||!uuid.test(actor)||!permissions.includes('approvals.read'))return null;
 const action=value.action as string,p=policies[action];if(!p||!row(value.target)||!row(value.maker)||!row(value.viewer)||!row(value.details)||!isMakerDecisionMode(value)||value.emergency!==false||value.requiredMakerPermission!==p.maker||value.requiredCheckerPermission!==p.checker||value.maker.kind!=='STAFF'||typeof value.maker.staffId!=='string'||!uuid.test(value.maker.staffId)||value.target.type!==p.target||typeof value.target.id!=='string'||(p.section?value.target.id!==p.section:!uuid.test(value.target.id))||typeof value.target.version!=='number'||!Number.isSafeInteger(value.target.version)||value.target.version<0||(!p.section&&value.target.version!==0)||!/^"[1-9]\d{0,8}"$/.test(etag))return null;
 const v=Number(etag.slice(1,-1));let body:unknown;try{body=JSON.parse(bodyText||'{}')}catch{return null}if(!row(body))return null;const reason=typeof body.reason==='string'?body.reason:null;
 const intent:A89CheckedIntent={id:String(value.id),action,kind,actor,version:v,targetType:p.target,targetId:value.target.id,targetVersion:value.target.version,maker:value.maker.staffId,reason,replay:false,mode:approvalAuthorization(value)!};
 if(value.status!=='PENDING'){
  if(kind==='cancel'||!permissions.includes(p.checker)||!matchesDecisionActor(value,actor)||value.status!==(kind==='approve'?'APPROVED':'REJECTED')||value.version!==v+1||value.etag!==`"${v+1}"`||!row(value.checker)||value.checker.kind!=='STAFF'||value.checker.staffId!==actor)return null;
  return {...intent,replay:true}; // backend ledger must still verify key + exact body
 }
 if(value.version!==v||value.etag!==etag||value.checker!==null||typeof value.expiresAt!=='string'||!Number.isFinite(Date.parse(value.expiresAt))||Date.parse(value.expiresAt)<=Date.now())return null;
 if(kind==='cancel')return value.maker.staffId===actor&&value.viewer.canCancel===true?intent:null;
 if(!matchesDecisionActor(value,actor)||!permissions.includes(p.checker)||value.viewer[kind==='approve'?'canApprove':'canReject']!==true||!row(value.viewer.stepUp))return null;
 const binding=value.viewer.stepUp[kind];if(!row(binding)||binding.operation!==`governance.${kind}`||binding.targetType!=='admin_approval_request'||binding.targetId!==value.id||binding.targetVersion!==v)return null;
 if(kind==='approve'){
  if(!row(value.details.review))return null;const review=value.details.review;
  if(action==='DOCUMENT_DOWNLOAD'&&!permissions.includes('documents.read'))return null;
  if(p.section&&(!row(review.checkerEligibility)||review.versionMatches!==true||review.checkerEligibility.hasActiveSuperAdminAssignment!==true||review.checkerEligibility.hasRequiredApprovalPermission!==true))return null;
 }
 return intent;
}
/** Successful mutation responses are action-only and must prove the reviewed decision. */
export function a89DecisionReceiptMatches(value:unknown,intent:A89CheckedIntent):boolean{
 if(!row(value)||!validateApproval(value).ok||!validA89ApprovalDetails(value.details,intent.action,false)||value.emergency!==false||value.requiredMakerPermission!==policies[intent.action]?.maker||value.requiredCheckerPermission!==policies[intent.action]?.checker||value.id!==intent.id||value.action!==intent.action||value.status!==(intent.kind==='approve'?'APPROVED':intent.kind==='reject'?'REJECTED':'CANCELLED')||value.version!==intent.version+1||value.etag!==`"${intent.version+1}"`||!isMakerDecisionMode(value)||approvalAuthorization(value)!==(intent.mode??'MAKER_CHECKER')||!row(value.target)||value.target.type!==intent.targetType||value.target.id!==intent.targetId||value.target.version!==intent.targetVersion||!row(value.maker)||value.maker.kind!=='STAFF'||value.maker.staffId!==intent.maker)return false;
 if(intent.kind==='cancel')return intent.actor===intent.maker&&value.checker===null&&value.decisionReason===intent.reason&&typeof value.decidedAt==='string'&&isUtcInstant(value.decidedAt)&&value.executedAt===null;
 return row(value.checker)&&value.checker.kind==='STAFF'&&value.checker.staffId===intent.actor&&value.decisionReason===intent.reason&&typeof value.decidedAt==='string'&&isUtcInstant(value.decidedAt)&&(intent.kind==='approve'?(typeof value.executedAt==='string'&&isUtcInstant(value.executedAt)):value.executedAt===null);
}
