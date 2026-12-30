"use client";
/** A8/A9 maker requests, restricted to the separately gated isolated test environment. */
import {useEffect,useRef,useState,type FormEvent} from 'react';
import {StepUpDialog} from '@/components/admin/a2/A2UI';
import {useViewerActor,useViewerPermissions} from '@/components/admin/live/ViewerPermissions';
import {newIdempotencyKey,send,sha256Hex} from '@/lib/admin-api/a2-client';
import {A89_REPORT_CATALOGUE} from '@/lib/admin-api/a89-reads-contract';
import {exportWindowError} from '@/lib/admin-api/a89-export-dates';
type Row=Record<string,unknown>;
type Action='DOCUMENT_DOWNLOAD'|'REPORT_EXPORT'|'AUDIT_EXPORT'|'SETTINGS_GENERAL_CHANGE'|'SETTINGS_SECURITY_CHANGE';
type Review={action:Action;actor:string;target:string;version:number;etag:string;body:string;snapshot:string;resourceId:string;key?:string};
const row=(x:unknown):x is Row=>!!x&&typeof x==='object'&&!Array.isArray(x),uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const approvalUuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const input='rounded border border-slate-400 p-2 text-sm',button='rounded border border-slate-400 px-3 py-2 text-sm disabled:opacity-50';
const config:Record<Action,{maker:string;readPermission:string;checker:string;targetType:'document_download_request'|'report_export_job'|'admin_settings'}>={
 DOCUMENT_DOWNLOAD:{maker:'documents.download.request',readPermission:'documents.read',checker:'documents.download.approve',targetType:'document_download_request'},
 REPORT_EXPORT:{maker:'reports.export.request',readPermission:'reports.read',checker:'reports.export.approve',targetType:'report_export_job'},
 AUDIT_EXPORT:{maker:'audit.export.request',readPermission:'audit.read',checker:'audit.export.approve',targetType:'report_export_job'},
 SETTINGS_GENERAL_CHANGE:{maker:'settings.general.manage',readPermission:'settings.read',checker:'settings.change.approve',targetType:'admin_settings'},
 SETTINGS_SECURITY_CHANGE:{maker:'settings.security.manage',readPermission:'settings.read',checker:'settings.change.approve',targetType:'admin_settings'},
};
function permitted(action:Action,data:Row,resourceId:string,permissions:readonly string[]):boolean{
 const p=config[action];if(!permissions.includes(p.maker)||!permissions.includes(p.readPermission))return false;
 if(action==='REPORT_EXPORT'){
  const cat=A89_REPORT_CATALOGUE as unknown as Record<string,{sourcePermission:string;columns:readonly string[];maxRows:number}>;if(!Object.hasOwn(cat,resourceId)||!permissions.includes(cat[resourceId].sourcePermission)||!Array.isArray(data.items))return false;
  const x=data.items.find(i=>row(i)&&i.reportKey===resourceId);return row(x)&&x.available===true&&x.sourcePermission===cat[resourceId].sourcePermission&&x.maxRows===cat[resourceId].maxRows&&JSON.stringify(x.columns)===JSON.stringify(cat[resourceId].columns);
 }
 if(action==='AUDIT_EXPORT')return true;
 const key=action==='DOCUMENT_DOWNLOAD'?'requestDownload':action==='SETTINGS_GENERAL_CHANGE'?'changeGeneral':'changeSecurity',all=row(data.availableActions)?data.availableActions:{},a=all[key];if(!row(a)||a.state!=='AVAILABLE'||a.requiredPermission!==p.maker||a.checkerPermission!==p.checker||!Array.isArray(a.blockers)||a.blockers.length!==0||!row(a.stepUp)||a.stepUp.operation!==`governance.request.${action}`||a.stepUp.targetType!==p.targetType)return false;
 if(action==='DOCUMENT_DOWNLOAD')return data.id===resourceId&&data.availability==='AVAILABLE'&&data.sourceEntitlement==='GRANTED'&&a.stepUp.targetVersion===0&&typeof a.stepUp.targetId==='string';
 const section=action==='SETTINGS_GENERAL_CHANGE'?'general':'security',s=data[section];return row(s)&&s.pendingApprovalRequestId===null&&typeof s.versionNo==='number'&&Number.isSafeInteger(s.versionNo)&&s.versionNo>=0&&s.etag===`"${s.versionNo}"`&&a.stepUp.targetId===section&&a.stepUp.targetVersion===s.versionNo;
}
export function MakerRequest89({action,data,resourceId,refresh}:{action:Action;data:Row;resourceId:string;refresh:()=>void}){
 const actor=useViewerActor(),permissions=useViewerPermissions(),p=config[action],storage=`a89.maker.v1.${action}.${actor}.${resourceId}`,settingsAction=action.startsWith('SETTINGS_'),section=action==='SETTINGS_GENERAL_CHANGE'?'general':'security',settings=settingsAction&&row(data[section])&&row((data[section] as Row).settings)?(data[section] as Row).settings as Row:{};
 const [reason,setReason]=useState(''),[from,setFrom]=useState(''),[to,setTo]=useState(''),[filterAction,setFilterAction]=useState(''),[filterActor,setFilterActor]=useState(''),[values,setValues]=useState<Row>(()=>({...settings})),[review,setReview]=useState<Review|null>(null),[held,setHeld]=useState<Review|null>(null),[challenge,setChallenge]=useState(false),[retry,setRetry]=useState(false),[busy,setBusy]=useState(false),[locked,setLocked]=useState(true),[notice,setNotice]=useState('');
 const active=useRef(true),inflight=useRef(false),attempt=useRef(0),current=useRef({data,actor,review});current.current={data,actor,review};
 useEffect(()=>{active.current=true;return()=>{active.current=false}},[]);
 useEffect(()=>{setReview(null);setValues({...settings});try{const raw=sessionStorage.getItem(storage);setLocked(!actor||raw!==null);if(!raw){setHeld(null);return}const saved:unknown=JSON.parse(raw);if(row(saved)&&saved.action===action&&saved.actor===actor&&saved.resourceId===resourceId&&typeof saved.body==='string'&&typeof saved.key==='string'&&typeof saved.target==='string'&&typeof saved.etag==='string'&&typeof saved.version==='number')setHeld(saved as Review);else setHeld(null)}catch{setLocked(true);setHeld(null)}},[action,actor,resourceId,storage]); // snapshot is rechecked before submission
 if(!actor||!permissions.includes(p.maker)||!permissions.includes(p.readPermission))return null;
 const available=permitted(action,data,resourceId,permissions);if(!available&&!locked)return null;
 const readPath=action==='DOCUMENT_DOWNLOAD'?`/a89/documents/${resourceId}`:action==='REPORT_EXPORT'?'/a89/reports/catalogue':settingsAction?'/a89/settings':null;
 const writePath=action==='DOCUMENT_DOWNLOAD'?`/a89/documents/${resourceId}/download-requests`:action==='REPORT_EXPORT'?'/a89/reports/exports':action==='AUDIT_EXPORT'?'/a89/audit-logs/exports':'/a89/settings/change-requests';
 function prepare(e:FormEvent){e.preventDefault();const why=reason.trim();if(locked||busy||!available||why.length<8||why.length>2000)return;
  if(action==='REPORT_EXPORT'||action==='AUDIT_EXPORT'){
   const error=exportWindowError(from||undefined,to||undefined,action==='AUDIT_EXPORT'?31:data.rangeDaysMax,action==='AUDIT_EXPORT');
   if(error){setNotice(error);return;}
  }
  try{
  const target=settingsAction?section:crypto.randomUUID();if(!settingsAction&&!uuid.test(target))throw Error();if(action==='DOCUMENT_DOWNLOAD'){const a=(data.availableActions as Row).requestDownload;if(!row(a)||!row(a.stepUp)||(a.stepUp.targetId!=='<client uuid>'&&a.stepUp.targetId!=='{requestId}'&&a.stepUp.targetId!==target))throw Error();}const s=settingsAction&&row(data[section])?data[section] as Row:null,version=s?Number(s.versionNo):0,etag=`"${version}"`;let body:Row;
  if(action==='DOCUMENT_DOWNLOAD')body={requestId:target,reason:why};else if(action==='REPORT_EXPORT')body={exportId:target,reportKey:resourceId,parameters:{...(from?{from}:{}),...(to?{to}:{})},reason:why};else if(action==='AUDIT_EXPORT')body={exportId:target,parameters:{from,to,...(filterAction?{action:filterAction}:{}),...(filterActor?{actorStaffId:filterActor}:{})},reason:why};else body={section,settings:values,reason:why};
  const text=JSON.stringify(body);setReview({action,actor,target,version,etag,body:text,snapshot:JSON.stringify(data),resourceId});setNotice('');
 }catch{setNotice('Review the inputs before continuing.')}}
 async function submit(token:string,digest:string,r:Review,isRetry:boolean){if(busy||inflight.current||!token)return;inflight.current=true;setBusy(true);setChallenge(false);setRetry(false);let reserved=isRetry;try{
  if(r.actor!==actor||r.action!==action||r.resourceId!==resourceId||await sha256Hex(r.body)!==digest||!active.current)throw Error('Review changed.');
  if(!isRetry){if(!active.current||current.current.review!==r||current.current.actor!==r.actor||JSON.stringify(current.current.data)!==r.snapshot||!permitted(action,current.current.data,resourceId,permissions))throw Error('Review changed.');
   if(readPath){const fresh=await send<Row>({method:'GET',path:readPath});if(!active.current||current.current.review!==r||current.current.actor!==r.actor||JSON.stringify(current.current.data)!==r.snapshot||JSON.stringify(fresh.data)!==r.snapshot||!permitted(action,fresh.data,resourceId,permissions))throw Error('Resource changed; reload.');}
   r={...r,key:newIdempotencyKey()};sessionStorage.setItem(storage,JSON.stringify({...r,snapshot:''}));setHeld({...r,snapshot:''});setLocked(true);reserved=true;
  }
  if(!r.key)throw Error('Missing original key.');const out=await send<Row>({method:'POST',path:writePath,bodyText:r.body,ifMatch:r.etag,idempotencyKey:r.key,stepUpToken:token});if(out.status!==202||out.data.action!==action||out.data.status!=='PENDING'||typeof out.data.id!=='string'||!approvalUuid.test(out.data.id)||!row(out.data.target)||out.data.target.id!==r.target||out.data.target.version!==r.version)throw Error('Unconfirmed receipt.');
  sessionStorage.removeItem(storage);setHeld(null);setLocked(false);setReview(null);setNotice(`Approval request ${out.data.id} is pending. No checker decision has occurred.`);refresh();
 }catch{setReview(null);setNotice(reserved?'Outcome unconfirmed. Check approvals; this tab remains locked. Only the original key and body may be replayed.':'Nothing submitted; reload and review the resource.')}finally{inflight.current=false;if(active.current)setBusy(false)}}
 const dialogAttempt=attempt.current;return <section className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3"><h3 className="font-semibold">Request {action.replaceAll('_',' ').toLowerCase()} — isolated testing only</h3><p className="text-xs">The request remains pending review. The backend records the decision mode; this page does not enable checker actions.</p>{locked&&<div role="alert"><p>A previous outcome may be unresolved. Check approvals before acting in another tab or device.</p>{held&&<button className={button} disabled={busy} onClick={()=>{attempt.current++;setRetry(true)}}>Re-authenticate and replay original request</button>}</div>}{notice&&<p role="status">{notice}</p>}
 {!locked&&!review&&<form className="space-y-2" onSubmit={prepare}>{(action==='REPORT_EXPORT'||action==='AUDIT_EXPORT')&&<div><p className="text-xs">Dates are UTC; the end date is exclusive. {action==='AUDIT_EXPORT'?'Both dates are required (up to 31 days; effective audit policy may be stricter).':'Enter both dates or leave both blank.'}</p><div className="flex flex-wrap gap-2"><label>From <input className={input} type="date" aria-label="From date" required={action==='AUDIT_EXPORT'} value={from} onChange={e=>setFrom(e.target.value)}/></label><label>To <input className={input} type="date" aria-label="To date" required={action==='AUDIT_EXPORT'} value={to} onChange={e=>setTo(e.target.value)}/></label></div></div>}{action==='AUDIT_EXPORT'&&<div className="flex gap-2"><input className={input} placeholder="Audit action (optional)" value={filterAction} maxLength={80} onChange={e=>setFilterAction(e.target.value)}/><input className={input} placeholder="Actor UUID (optional)" value={filterActor} onChange={e=>setFilterActor(e.target.value)}/></div>}
 {settingsAction&&<div className="grid gap-2 sm:grid-cols-2">{(section==='general'?[['downloadWindowMinutes',1,15],['exportRetentionHours',1,72],['auditExportMaxRangeDays',1,31]]:[['idleTimeoutMinutes',5,15],['absoluteTimeoutHours',1,8]]).map(([name,min,max])=><label key={String(name)}>{String(name)} <input className={input} type="number" aria-label={String(name)} min={Number(min)} max={Number(max)} required value={String(values[String(name)]??'')} onChange={e=>setValues(v=>({...v,[String(name)]:Number(e.target.value)}))}/></label>)}</div>}
 <label className="block">Reason <textarea className="block w-full rounded border p-2" value={reason} minLength={8} maxLength={2000} required onChange={e=>setReason(e.target.value)}/></label><button className={button} disabled={busy||!available}>Review approval request</button></form>}
 {review&&<div><p>Target {review.target} · version {review.version}</p><pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded bg-white p-2 text-xs">{JSON.stringify(JSON.parse(review.body),null,2)}</pre><button className={button} disabled={busy||locked} onClick={()=>{attempt.current++;setChallenge(true)}}>Authenticate and request approval</button> <button className={button} disabled={busy} onClick={()=>setReview(null)}>Cancel</button></div>}
 {challenge&&review&&<StepUpDialog open title="Request approval" operation={`governance.request.${action}`} targetType={p.targetType} targetId={review.target} targetVersion={review.version} bodyText={review.body} summary={[["Action",action],["Target",review.target],["Version",String(review.version)]]} consequence="The request remains pending review." onCancel={()=>{attempt.current++;setChallenge(false)}} onAuthorized={({stepUpToken,payloadHash})=>{if(attempt.current===dialogAttempt&&challenge)void submit(stepUpToken,payloadHash,review,false)}}/>}
 {retry&&held&&<StepUpDialog open title="Replay original request" operation={`governance.request.${action}`} targetType={p.targetType} targetId={held.target} targetVersion={held.version} bodyText={held.body} summary={[["Action",action],["Target",held.target],["Original version",String(held.version)]]} consequence="Only the original body and idempotency key will be used." onCancel={()=>{attempt.current++;setRetry(false)}} onAuthorized={({stepUpToken,payloadHash})=>{if(attempt.current===dialogAttempt&&retry)void submit(stepUpToken,payloadHash,held,true)}}/>}
 </section>;
}
