/** Restricted synthetic retrieval relay. Authorization and consumption remain backend-enforced. */
import {NextResponse,type NextRequest} from 'next/server';
import {adminBffHostDenial,STAFF_CSRF_HEADER} from '@/lib/admin/host-policy';
import {NO_STORE,fail,sameOrigin,csrfVerdict} from './bff';
import {callAdmin,callAdminCsv,readBackendBase,readReleaseGates,readSigningMaterial} from './upstream';
import {resolveClientIpFromHeaders} from './client-ip';
import {credentialCookieName} from './cookies';
import {validateA1Session} from './session-a1';
import {validSchema67} from './a67-schema-validate';
import {A89_READ_SCHEMAS,A89_REPORT_CATALOGUE} from './a89-reads-contract';
import {csvMatch} from './a89-csv';
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const schemas=A89_READ_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema67>[3]>;
export async function handleA89Csv(req:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const host=req.headers.get('host'),denied=adminBffHostDenial(host,req.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const found=csvMatch(req.method,segments);if(!found)return fail(404,'RESOURCE_NOT_FOUND','Unknown operation.');const {kind,id}=found,backend=readBackendBase();
 if(process.env.NODE_ENV!=='development'||process.env.ADMIN_A89_TEST_CSV_RETRIEVAL_ENABLED!=='approved-v1'||process.env.ADMIN_A4A5_READ_ONLY_ENABLED!==undefined||process.env.ADMIN_STAFF_GOVERNANCE_ENABLED!=='approved-v1'||process.env[kind==='reports'?'ADMIN_REPORTS_ENABLED':'ADMIN_AUDIT_LOGS_ENABLED']!=='approved-v1'||!readReleaseGates().ok||!readSigningMaterial().ok||!backend.ok||new URL(backend.base).hostname!=='127.0.0.1'||host?.split(':')[0]!=='admin.a45.test')return fail(503,'FEATURE_UNAVAILABLE','CSV retrieval is restricted to isolated testing.');
 if(!resolveClientIpFromHeaders(req.headers,process.env).ok)return fail(503,'FEATURE_UNAVAILABLE','Admin integration unavailable.');if(!sameOrigin(req))return fail(403,'ORIGIN_REJECTED','Invalid request origin.');if(csrfVerdict(req)!=='ok')return fail(403,'CSRF_REJECTED','Security token required.');
 if(req.nextUrl.search||Number(req.headers.get('content-length')??0)>0||req.body!==null)return fail(400,'VALIDATION_FAILED','This operation does not accept a request body.');
 const cookie=credentialCookieName('session'),credentialValue=cookie?req.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,'UNAUTHENTICATED','Staff sign-in required.');
 const args={credentialValue,activity:'passive' as const,requestHeaders:req.headers};const session=await callAdmin({operation:'session',...args});if(!session.ok)return fail(401,'UNAUTHENTICATED','An MFA-verified staff session is required.');const actor=validateA1Session(session.json),permission=kind==='reports'?'reports.export.request':'audit.export.request';if(!actor.ok||!actor.session.permissions.includes(permission))return fail(403,'FORBIDDEN','Export permission is required.');
 const detail=await callAdmin({operation:kind==='reports'?'a89.read.getReportExport':'a89.read.getAuditExport',params:{exportId:id},...args});
 if(!detail.ok||detail.status!==200||!row(detail.json)||!row(detail.json.data)||!validSchema67({$ref:'#/components/schemas/ExportJob'},detail.json.data,0,schemas))return fail(503,'FEATURE_UNAVAILABLE','The export could not be confirmed.');
 const d=detail.json.data,a=row(d.availableActions)?d.availableActions.retrieve:null;if(d.id!==id||d.kind!==(kind==='reports'?'REPORT':'AUDIT')||d.requestedByStaffId!==actor.session.staffId||d.status!=='READY'||typeof d.expiresAt!=='string'||Date.parse(d.expiresAt)<=Date.now()||typeof d.retrievalsRemaining!=='number'||d.retrievalsRemaining<1||d.retrievalsRemaining>3||!row(a)||a.state!=='AVAILABLE'||a.requiredPermission!==permission||!Array.isArray(a.blockers)||a.blockers.length!==0)return fail(403,'FORBIDDEN','The export is not available for retrieval.');
 if(kind==='reports') {const catalogue=A89_REPORT_CATALOGUE as unknown as Record<string,{sourcePermission:string}>;if(typeof d.reportKey!=='string'||!Object.hasOwn(catalogue,d.reportKey)||!actor.session.permissions.includes(catalogue[d.reportKey].sourcePermission))return fail(403,'FORBIDDEN','Source permission is required.');}
 const streamed=await callAdminCsv({operation:`a89.csv.${kind}`,params:{exportId:id},credentialValue,csrfToken:req.headers.get(STAFF_CSRF_HEADER)??undefined,activity:'interactive',requestHeaders:req.headers});if(!streamed.ok)return fail(streamed.status,'ADMIN_REQUEST_FAILED','The retrieval outcome could not be confirmed.');
 const response=streamed.response;if(response.status!==200){const status=[401,403,404,422,503].includes(response.status)?response.status:502;await response.body?.cancel();return fail(status,'ADMIN_REQUEST_FAILED','The export could not be retrieved.');}
 const type=response.headers.get('content-type')??'',disposition=response.headers.get('content-disposition')??'',sha=response.headers.get('x-sf-content-sha256')??'',remaining=response.headers.get('x-sf-retrievals-remaining')??'';
 if(!/^text\/csv(?:\s*;|$)/i.test(type)||!/^attachment(?:\s*;|$)/i.test(disposition)||!/^[a-f0-9]{64}$/.test(sha)||sha!==d.contentSha256||!/^[0-2]$/.test(remaining)||Number(remaining)>=d.retrievalsRemaining||!response.body){await response.body?.cancel();return fail(502,'INVALID_RESPONSE','The retrieval outcome could not be confirmed.');}
 return new NextResponse(response.body,{status:200,headers:{...NO_STORE,'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment','X-Content-Type-Options':'nosniff','X-SF-Content-SHA256':sha,'X-SF-Retrievals-Remaining':remaining}});
}
