/** Isolated-development maker requests; upstream must enforce token binding atomically. */
import {NextResponse,type NextRequest} from 'next/server';
import {adminBffHostDenial,STAFF_CSRF_HEADER} from '@/lib/admin/host-policy';
import {NO_STORE,fail,sameOrigin,csrfVerdict} from './bff';
import {callAdmin} from './upstream';
import {a89SyntheticMakerAllowed} from './a89-synthetic-maker-gate';
import {resolveClientIpFromHeaders} from './client-ip';
import {credentialCookieName} from './cookies';
import {validateA1Session} from './session-a1';
import {validIfMatch,validIdempotencyKey} from './a2-headers';
import {validSchema67} from './a67-schema-validate';
import {validateApproval} from './a2-validate';
import {classifyA2Error} from './a2-errors';
import {A89_READ_SCHEMAS,A89_REPORT_CATALOGUE} from './a89-reads-contract';
import {matchA89Maker} from './a89-maker';
const row=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
const schemas=A89_READ_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema67>[3]>;
const valid=(n:string,x:unknown)=>validSchema67({$ref:`#/components/schemas/${n}`},x,0,schemas);
const uuid4=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const names={document:'DownloadRequestBody',report:'ReportExportBody',audit:'AuditExportBody',settings:'SettingsChangeBody'} as const;
const flag={document:'ADMIN_DOCUMENTS_ENABLED',report:'ADMIN_REPORTS_ENABLED',audit:'ADMIN_AUDIT_LOGS_ENABLED',settings:'ADMIN_SETTINGS_ENABLED'} as const;
function actionReady(a:unknown,action:string,maker:string,checker:string,targetType:string,targetId:string,version:number,clientTarget=false):boolean{
 if(!row(a)||a.state!=='AVAILABLE'||a.requiredPermission!==maker||a.checkerPermission!==checker||a.approvalRequestId!==null||!Array.isArray(a.blockers)||a.blockers.length||!row(a.stepUp))return false;
 const b=a.stepUp;return b.operation===`governance.request.${action}`&&b.targetType===targetType&&(b.targetId===targetId||(clientTarget&&(b.targetId==='<client uuid>'||b.targetId==='{requestId}')))&&b.targetVersion===version;
}
function receiptMatches(x:unknown,action:string,type:string,target:string,version:number,maker:string,checker:string,actor:string):boolean{
 if(!row(x)||!valid('ApprovalRequest',x)||!validateApproval(x).ok||x.action!==action||x.status!=='PENDING'||x.decisionMode!=='MAKER_CHECKER'||x.checker!==null||x.requiredMakerPermission!==maker||x.requiredCheckerPermission!==checker||!row(x.target)||x.target.type!==type||x.target.id!==target||x.target.version!==version||!row(x.maker)||x.maker.kind!=='STAFF'||x.maker.staffId!==actor||!row(x.details)||Object.keys(x.details).length!==1||x.details.action!==action||!row(x.viewer)||typeof x.viewer.canApprove!=='boolean'||typeof x.viewer.canReject!=='boolean'||typeof x.viewer.canCancel!=='boolean')return false;
 return typeof x.version==='number'&&Number.isSafeInteger(x.version)&&x.version>=1&&x.etag===`"${x.version}"`;
}
function daysValid(p:Record<string,unknown>,max:number,required:boolean):boolean{
 const from=p.from,to=p.to;if(required&&(typeof from!=='string'||typeof to!=='string'))return false;
 if(from===undefined||to===undefined)return true;if(typeof from!=='string'||typeof to!=='string')return false;
 const a=Date.parse(from+'T00:00:00.000Z'),b=Date.parse(to+'T00:00:00.000Z');return Number.isFinite(a)&&Number.isFinite(b)&&b>=a&&(b-a)<=max*86400000;
}
export async function handleA89Maker(req:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const host=req.headers.get('host'),denied=adminBffHostDenial(host,req.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const m=matchA89Maker(req.method,segments);if(!m)return fail(404,'RESOURCE_NOT_FOUND','Unknown operation.');const {kind}=m;
 if(!a89SyntheticMakerAllowed(host)||process.env[flag[kind]]!=='approved-v1'||(kind==='document'&&process.env.ADMIN_DOCUMENT_DOWNLOADS_ENABLED!=='approved-v1'))return fail(503,'FEATURE_UNAVAILABLE','Maker requests are restricted to isolated testing.');
 if(!resolveClientIpFromHeaders(req.headers,process.env).ok)return fail(503,'FEATURE_UNAVAILABLE','Admin integration unavailable.');if(!sameOrigin(req))return fail(403,'ORIGIN_REJECTED','Invalid request origin.');if(csrfVerdict(req)!=='ok')return fail(403,'CSRF_REJECTED','Security token required.');
 const cookie=credentialCookieName('session'),credentialValue=cookie?req.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,'UNAUTHENTICATED','Staff sign-in required.');
 if(req.nextUrl.search||!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')??''))return fail(400,'VALIDATION_FAILED','Invalid request.');const length=Number(req.headers.get('content-length')??0);if(!Number.isFinite(length)||length<0||length>65536)return fail(413,'PAYLOAD_TOO_LARGE','Request too large.');const text=await req.text();if(new TextEncoder().encode(text).length>65536)return fail(413,'PAYLOAD_TOO_LARGE','Request too large.');let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,'VALIDATION_FAILED','Invalid JSON.');}
 if(!row(body)||!valid(names[kind],body)||typeof body.reason!=='string'||body.reason!==body.reason.trim()||body.reason.length<8)return fail(400,'VALIDATION_FAILED','Request details are invalid.');
 const key=validIdempotencyKey(req.headers.get('idempotency-key'));if(!key)return fail(400,'IDEMPOTENCY_KEY_REQUIRED','A valid idempotency key is required.');const etag=validIfMatch(req.headers.get('if-match'));if(!etag||!/^"(?:0|[1-9]\d{0,8})"$/.test(etag))return fail(428,'PRECONDITION_REQUIRED','The current version is required.');const token=req.headers.get('x-sf-step-up');if(!token||token.length<8||token.length>4096||/[\s,]/.test(token))return fail(403,'STEP_UP_REQUIRED','Re-authentication is required.');
 const action=kind==='document'?'DOCUMENT_DOWNLOAD':kind==='report'?'REPORT_EXPORT':kind==='audit'?'AUDIT_EXPORT':body.section==='general'?'SETTINGS_GENERAL_CHANGE':'SETTINGS_SECURITY_CHANGE';
 const maker=kind==='document'?'documents.download.request':kind==='report'?'reports.export.request':kind==='audit'?'audit.export.request':body.section==='general'?'settings.general.manage':'settings.security.manage';
 const routePerm=kind==='document'?'documents.read':kind==='report'?'reports.read':kind==='audit'?'audit.read':'settings.read',checker=kind==='document'?'documents.download.approve':kind==='report'?'reports.export.approve':kind==='audit'?'audit.export.approve':'settings.change.approve',type=kind==='document'?'document_download_request':kind==='settings'?'admin_settings':'report_export_job';
 const target=kind==='settings'?body.section:kind==='document'?body.requestId:body.exportId;if(typeof target!=='string'||(kind!=='settings'&&!uuid4.test(target)))return fail(400,'VALIDATION_FAILED','A UUIDv4 target is required.');
 const version=Number(etag.slice(1,-1));if(kind!=='settings'&&version!==0)return fail(409,'RESOURCE_VERSION_STALE','A new request must use version zero.');
 const args={credentialValue,activity:'passive' as const,requestHeaders:req.headers};const ses=await callAdmin({operation:'session',...args});if(!ses.ok)return fail(401,'UNAUTHENTICATED','An MFA-verified staff session is required.');const actor=validateA1Session(ses.json);if(!actor.ok||!actor.session.permissions.includes(routePerm)||!actor.session.permissions.includes(maker))return fail(403,'FORBIDDEN','The required maker permission is missing.');
 let pending:string|null=null;
 if(kind==='document'){
  const current=await callAdmin({operation:'a89.read.getDocument',params:{documentId:m.documentId},...args});if(!current.ok||current.status!==200||!row(current.json)||!row(current.json.data)||!valid('DocumentDetail',current.json.data))return fail(404,'RESOURCE_NOT_FOUND','Document not available.');const d=current.json.data,a=row(d.availableActions)?d.availableActions.requestDownload:null;
  if(d.id!==m.documentId||d.availability!=='AVAILABLE'||d.sourceEntitlement!=='GRANTED')return fail(404,'RESOURCE_NOT_FOUND','Document not available.');
  if(!actionReady(a,action,maker,checker,type,target,version,true)){if(row(a)&&a.state==='PENDING_APPROVAL'&&typeof a.approvalRequestId==='string')pending=a.approvalRequestId;else return fail(403,'FORBIDDEN','The action is not available.');}
 }
 if(kind==='settings'){
  const current=await callAdmin({operation:'a89.read.getSettings',...args});if(!current.ok||current.status!==200||!row(current.json)||!row(current.json.data)||!valid('SettingsView',current.json.data))return fail(503,'FEATURE_UNAVAILABLE','Settings could not be confirmed.');const d=current.json.data,section=typeof body.section==='string'?d[body.section]:null,a=row(d.availableActions)?d.availableActions[body.section==='general'?'changeGeneral':'changeSecurity']:null;
  if(!row(d.floors)||d.floors.mfaRequired!==true||d.floors.maxConcurrentSessions!==1||d.floors.idleTimeoutMinutesMax!==15||d.floors.absoluteTimeoutHoursMax!==8||!row(section)||section.versionNo!==version||section.etag!==etag)return fail(409,'RESOURCE_VERSION_STALE','Settings changed; reload before submitting.');
  if(!actionReady(a,action,maker,checker,type,target,version)){if(row(a)&&a.state==='PENDING_APPROVAL'&&typeof a.approvalRequestId==='string'&&a.approvalRequestId===section.pendingApprovalRequestId)pending=a.approvalRequestId;else return fail(403,'FORBIDDEN','The action is not available.');}
  if(!pending&&row(section.settings)&&row(body.settings)&&Object.keys(section.settings).length===Object.keys(body.settings).length&&Object.keys(section.settings).every(k=>section.settings&&row(section.settings)&&row(body.settings)&&section.settings[k]===body.settings[k]))return fail(422,'SETTINGS_UNCHANGED','Settings are unchanged.');
 }
 if(kind==='report'){
  const cat=await callAdmin({operation:'a89.read.getReportCatalogue',...args});if(!cat.ok||cat.status!==200||!row(cat.json)||!row(cat.json.data)||!valid('ReportCatalogue',cat.json.data)||!Array.isArray(cat.json.data.items))return fail(503,'FEATURE_UNAVAILABLE','Report catalogue could not be confirmed.');const catalogue=A89_REPORT_CATALOGUE as unknown as Record<string,{columns:readonly string[];sourcePermission:string;maxRows:number}>;
  if(cat.json.data.items.length!==4||new Set(cat.json.data.items.map(x=>row(x)?x.reportKey:null)).size!==4||cat.json.data.items.some(x=>!row(x)||typeof x.reportKey!=='string'||!Object.hasOwn(catalogue,x.reportKey)||x.sourcePermission!==catalogue[x.reportKey].sourcePermission||x.maxRows!==catalogue[x.reportKey].maxRows||JSON.stringify(x.columns)!==JSON.stringify(catalogue[x.reportKey].columns)))return fail(502,'INVALID_RESPONSE','Report catalogue could not be confirmed.');
  const item=cat.json.data.items.find(x=>row(x)&&x.reportKey===body.reportKey);if(!row(item)||item.available!==true||typeof item.sourcePermission!=='string'||!actor.session.permissions.includes(item.sourcePermission))return fail(403,'FORBIDDEN','Source report permission is required.');if(!row(body.parameters)||typeof cat.json.data.rangeDaysMax!=='number'||cat.json.data.rangeDaysMax<1||cat.json.data.rangeDaysMax>31||!daysValid(body.parameters,cat.json.data.rangeDaysMax,false))return fail(400,'VALIDATION_FAILED','Invalid report date range.');
 }
 if(kind==='audit'&&(!row(body.parameters)||!daysValid(body.parameters,31,true)))return fail(400,'VALIDATION_FAILED','Invalid audit date range.');
 if(pending){const prior=await callAdmin({operation:'approval',params:{approvalId:pending},...args});if(!prior.ok||!row(prior.json)||!receiptMatches(prior.json.data,action,type,target,version,maker,checker,actor.session.staffId))return fail(409,'APPROVAL_ALREADY_PENDING','A request is already pending; reload approvals.');}
 const result=await callAdmin({operation:`a89.maker.${kind}`,params:kind==='document'?{documentId:m.documentId}:{},body:text,credentialValue,csrfToken:req.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:key,ifMatch:etag,stepUpToken:token,activity:'interactive',requestHeaders:req.headers});
 if(!result.ok){if(!result.upstream)return fail(504,'UPSTREAM_UNREACHABLE','Outcome unknown; inspect approvals before retrying.');const st=result.upstream.status;if([400,401,403,404,409,422,428,503].includes(st)&&valid('Error',result.upstream.json)&&row(result.upstream.json)&&row(result.upstream.json.error)){
  const error=result.upstream.json.error,context=row(error.context)?error.context:{},safe:Record<string,unknown>={};
  if(typeof context.currentVersion==='number'&&Number.isSafeInteger(context.currentVersion)&&context.currentVersion>=0)safe.currentVersion=context.currentVersion;
  if(typeof context.approvalRequestId==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(context.approvalRequestId))safe.approvalRequestId=context.approvalRequestId;
  if(Array.isArray(context.blockers))safe.blockers=context.blockers.filter((x:unknown)=>typeof x==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(x)).slice(0,20);
  if(typeof context.requiredPermission==='string'&&/^[a-z][a-z0-9.-]{1,79}$/.test(context.requiredPermission))safe.requiredPermission=context.requiredPermission;
  if(typeof context.feature==='string'&&/^[A-Z_]{3,60}$/.test(context.feature))safe.feature=context.feature;
  return NextResponse.json({error:classifyA2Error(st,{error:{code:error.code,context:safe}})},{status:st,headers:NO_STORE});
 }return fail(502,'INVALID_RESPONSE','The approval request outcome could not be confirmed.');}
 if(result.status!==202||!row(result.json)||!valid('Meta',result.json.meta)||!receiptMatches(result.json.data,action,type,target,version,maker,checker,actor.session.staffId))return fail(502,'INVALID_RESPONSE','The outcome could not be confirmed; inspect approvals.');
 const d=result.json.data as Record<string,unknown>,v=d.viewer as Record<string,unknown>;return NextResponse.json({data:{id:d.id,action:d.action,status:d.status,version:d.version,etag:d.etag,decisionMode:d.decisionMode,checker:null,target:{type,id:target,version},maker:{kind:'STAFF',staffId:actor.session.staffId},requiredMakerPermission:maker,requiredCheckerPermission:checker,details:{action},viewer:{canApprove:v.canApprove,canReject:v.canReject,canCancel:v.canCancel}},meta:{}},{status:202,headers:NO_STORE});
}
