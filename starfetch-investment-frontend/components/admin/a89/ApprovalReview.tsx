"use client";
import {isA89ApprovalAction,validA89ReviewBinding} from '@/lib/admin-api/a89-step-up-policy';
type R=Record<string,unknown>;
const row=(v:unknown):v is R=>!!v&&typeof v==='object'&&!Array.isArray(v);
function Fields({label,value}:{label:string;value:R}){return <section><h5 className="font-bold">{label}</h5><dl>{Object.entries(value).map(([k,v])=><div key={k}><dt className="text-slate-600">{k}</dt><dd className="break-words">{v===null?'Not available':String(v)}</dd></div>)}</dl></section>}
/** Only the separately fetched, validated individual approval detail is accepted. */
export function A89ApprovalReview({approval}:{approval:unknown}){
 if(!row(approval)||!isA89ApprovalAction(approval.action))return null;
 if(!validA89ReviewBinding(approval)||!row(approval.details)||!row(approval.details.review))return <p role="status">Authoritative review unavailable. Approval remains blocked.</p>;
 const review=approval.details.review,action=approval.action;
 return <section className="mt-4 space-y-2 rounded border border-slate-300 p-3 text-xs"><h4 className="font-bold">Authoritative submitted review</h4>
 {action==='DOCUMENT_DOWNLOAD'&&row(review.document)&&<><p>Current entitled metadata; not a historical file snapshot.</p><Fields label="Document metadata" value={review.document}/></>}
 {(action==='REPORT_EXPORT'||action==='AUDIT_EXPORT')&&<><p>Export ID: {String(review.exportId)}</p>{action==='REPORT_EXPORT'&&<p>Report: {String(review.reportKey)}</p>}{row(review.parameters)&&<Fields label="Submitted filters (to exclusive)" value={review.parameters}/>}</>}
 {(action==='SETTINGS_GENERAL_CHANGE'||action==='SETTINGS_SECURITY_CHANGE')&&<><p>Section: {String(review.section)}. Base version: {String(review.baseVersionNo)}. Current version: {String(review.currentVersionNo)}.</p><div className="grid gap-4 md:grid-cols-3">{row(review.baseSettings)&&<Fields label="Base settings" value={review.baseSettings}/>} {row(review.currentSettings)&&<Fields label="Current settings" value={review.currentSettings}/>} {row(review.proposedSettings)&&<Fields label="Proposed settings" value={review.proposedSettings}/>}</div>{review.versionMatches!==true&&<p role="alert">Settings changed since this request. Approval is blocked; refresh the detail.</p>}</>}
 </section>;
}
