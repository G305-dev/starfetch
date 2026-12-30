import {approvalAuthorization} from "./approval-authorization";
import {validSchema67} from './a67-schema-validate';
import {A89_REVIEW_SCHEMAS} from './a89-review-schema';
/** Closed A8/A9 step-up action/target bindings; independent of authorization. */
export const A89_STEP_UP_BINDINGS = {
  'governance.request.DOCUMENT_DOWNLOAD':'document_download_request',
  'governance.request.REPORT_EXPORT':'report_export_job',
  'governance.request.AUDIT_EXPORT':'report_export_job',
  'governance.request.SETTINGS_GENERAL_CHANGE':'admin_settings',
  'governance.request.SETTINGS_SECURITY_CHANGE':'admin_settings',
} as const;
export type A89StepUpOperation=keyof typeof A89_STEP_UP_BINDINGS;
export function isA89StepUpOperation(value:unknown):value is A89StepUpOperation{return typeof value==='string'&&Object.hasOwn(A89_STEP_UP_BINDINGS,value)}

/** A8/A9 approval payload must not expose the stored request body. */
export function isA89ApprovalAction(value:unknown):boolean{return typeof value==='string'&&isA89StepUpOperation(`governance.request.${value}`)}
export function validA89ApprovalDetails(value:unknown,action:unknown,allowReview=true):boolean{
 if(!isA89ApprovalAction(action)||!value||typeof value!=='object'||Array.isArray(value))return false;
 const d=value as Record<string,unknown>;if(d.action!==action||(!allowReview&&Object.hasOwn(d,'review')))return false;
 return validSchema67({$ref:'#/components/schemas/A8A9ApprovalDetails'},d,0,A89_REVIEW_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema67>[3]>);
}
/** Bind a detail projection to the request, not to a client draft or queue row. */
export function validA89ReviewBinding(approval:unknown):boolean{
 if(!approval||typeof approval!=='object'||Array.isArray(approval))return false;
 const a=approval as Record<string,unknown>;if(!validA89ApprovalDetails(a.details,a.action))return false;
 const d=a.details as Record<string,unknown>;if(!Object.hasOwn(d,'review'))return true;
 const r=d.review as Record<string,unknown>,t=a.target;if(!t||typeof t!=='object'||Array.isArray(t))return false;
 const target=t as Record<string,unknown>;
 if(a.action==='DOCUMENT_DOWNLOAD')return target.type==='document_download_request'&&target.version===0&&r.requestId===target.id;
 if(a.action==='REPORT_EXPORT'||a.action==='AUDIT_EXPORT')return target.type==='report_export_job'&&target.version===0&&r.exportId===target.id;
 if(a.action==='SETTINGS_GENERAL_CHANGE'||a.action==='SETTINGS_SECURITY_CHANGE'){
  const section=a.action==='SETTINGS_GENERAL_CHANGE'?'general':'security';
  if(target.type!=='admin_settings'||target.id!==section||r.section!==section||r.baseVersionNo!==target.version)return false;
  if(r.versionMatches!==(r.baseVersionNo===r.currentVersionNo))return false;
  if(r.versionMatches===true){const base=r.baseSettings as Record<string,unknown>,current=r.currentSettings as Record<string,unknown>;if(Object.keys(base).length!==Object.keys(current).length||!Object.keys(base).every(k=>base[k]===current[k]))return false;}
  return true;
 }
 return false;
}

/** Full 0.8.1 detail envelope data, used only for an individual GET. */
export function validA89ApprovalDetail(value:unknown):boolean{
 return !!approvalAuthorization(value)&&validSchema67({$ref:'#/components/schemas/A8A9ApprovalDetail'},value,0,A89_REVIEW_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema67>[3]>)&&validA89ReviewBinding(value);
}
