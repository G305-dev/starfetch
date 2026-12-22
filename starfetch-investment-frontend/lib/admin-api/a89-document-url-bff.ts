/** Ephemeral URL issuance: never log, cache, persist or render signed URLs. */
import {NextResponse,type NextRequest} from 'next/server';
import {adminBffHostDenial,STAFF_CSRF_HEADER} from '@/lib/admin/host-policy';
import {NO_STORE,fail,sameOrigin,csrfVerdict} from './bff';
import {callAdmin,readBackendBase,readReleaseGates,readSigningMaterial} from './upstream';
import {resolveClientIpFromHeaders} from './client-ip';
import {credentialCookieName} from './cookies';
import {validateA1Session} from './session-a1';
import {validSchema67} from './a67-schema-validate';
import {A89_READ_SCHEMAS} from './a89-reads-contract';
import {documentUrlMatch} from './a89-document-url';
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const schemas=A89_READ_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema67>[3]>;
const valid=(name:string,v:unknown)=>validSchema67({$ref:`#/components/schemas/${name}`},v,0,schemas);
// The shared validator intentionally rejects unknown formats; validate URI separately below.
const signedUrlSchema={...A89_READ_SCHEMAS.SignedDocumentUrl,properties:{...A89_READ_SCHEMAS.SignedDocumentUrl.properties,url:{type:'string',minLength:1,maxLength:8192}}};
export async function handleA89DocumentUrl(req:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const host=req.headers.get('host'),denied=adminBffHostDenial(host,req.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const match=documentUrlMatch(req.method,segments);if(!match)return fail(404,'RESOURCE_NOT_FOUND','Unknown operation.');const {id,grant}=match,backend=readBackendBase();
 if(process.env.NODE_ENV!=='development'||process.env.ADMIN_A89_TEST_DOCUMENT_URLS_ENABLED!=='approved-v1'||process.env.ADMIN_A4A5_READ_ONLY_ENABLED!==undefined||process.env.ADMIN_STAFF_GOVERNANCE_ENABLED!=='approved-v1'||process.env.ADMIN_DOCUMENTS_ENABLED!=='approved-v1'||(grant&&process.env.ADMIN_DOCUMENT_DOWNLOADS_ENABLED!=='approved-v1')||!readReleaseGates().ok||!readSigningMaterial().ok||!backend.ok||new URL(backend.base).hostname!=='127.0.0.1'||host?.split(':')[0]!=='admin.a45.test')return fail(503,'FEATURE_UNAVAILABLE','Document URL issuance is restricted to isolated testing.');
 if(!resolveClientIpFromHeaders(req.headers,process.env).ok)return fail(503,'FEATURE_UNAVAILABLE','Admin integration unavailable.');if(!sameOrigin(req))return fail(403,'ORIGIN_REJECTED','Invalid request origin.');if(csrfVerdict(req)!=='ok')return fail(403,'CSRF_REJECTED','Security token required.');
 if(req.nextUrl.search||Number(req.headers.get('content-length')??0)>0||req.body!==null)return fail(400,'VALIDATION_FAILED','This operation does not accept a request body.');
 const cookie=credentialCookieName('session'),credentialValue=cookie?req.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,'UNAUTHENTICATED','Staff sign-in required.');
 const args={credentialValue,activity:'passive' as const,requestHeaders:req.headers};const sess=await callAdmin({operation:'session',...args});if(!sess.ok)return fail(401,'UNAUTHENTICATED','An MFA-verified staff session is required.');const actor=validateA1Session(sess.json),permission=grant?'documents.download.request':'documents.view';if(!actor.ok||!actor.session.permissions.includes(permission))return fail(403,'FORBIDDEN','Document permission is required.');
 const current=await callAdmin({operation:'a89.read.getDocument',params:{documentId:id},...args});if(!current.ok||current.status!==200||!row(current.json)||!row(current.json.data)||!valid('DocumentDetail',current.json.data))return fail(404,'RESOURCE_NOT_FOUND','Document not available.');const d=current.json.data;
 if(d.id!==id||d.availability!=='AVAILABLE'||d.sourceEntitlement!=='GRANTED')return fail(404,'RESOURCE_NOT_FOUND','Document not available.');
 if(grant){if(!Array.isArray(d.myDownloadGrants)||!d.myDownloadGrants.some(g=>row(g)&&g.grantId===grant&&g.kind==='DOWNLOAD'&&g.state==='AWAITING_REDEMPTION'&&g.staffId===actor.session.staffId&&typeof g.expiresAt==='string'&&Date.parse(g.expiresAt)>Date.now()&&g.redeemedAt===null))return fail(403,'FORBIDDEN','The grant is not available for redemption.');}
 else{const a=row(d.availableActions)?d.availableActions.view:null;if(!row(a)||a.state!=='AVAILABLE'||a.requiredPermission!==permission||!Array.isArray(a.blockers)||a.blockers.length!==0)return fail(403,'FORBIDDEN','The action is not available.');}
 const result=await callAdmin({operation:grant?'a89.document.redeem':'a89.document.view',params:grant?{documentId:id,grantId:grant}:{documentId:id},credentialValue,csrfToken:req.headers.get(STAFF_CSRF_HEADER)??undefined,activity:'interactive',requestHeaders:req.headers});
 if(!result.ok){if(!result.upstream)return fail(504,'UPSTREAM_UNREACHABLE','The issuance outcome could not be confirmed.');const status=[401,403,404,409,422,503].includes(result.upstream.status)?result.upstream.status:502;return fail(status,'ADMIN_REQUEST_FAILED','The document could not be accessed.');}
 if(result.status!==200||!row(result.json)||!row(result.json.data)||!valid('Meta',result.json.meta)||!validSchema67(signedUrlSchema,result.json.data,0,schemas))return fail(502,'INVALID_RESPONSE','The issuance outcome could not be confirmed.');
 const out=result.json.data,now=Date.now(),expiry=typeof out.expiresAt==='string'?Date.parse(out.expiresAt):NaN;let secure=false;try{const u=new URL(String(out.url));secure=u.protocol==='https:'&&!u.username&&!u.password&&!u.hash}catch{}
 if(!secure||!Number.isFinite(expiry)||expiry<=now||expiry-now>60000||out.disposition!==(grant?'attachment':'inline')||out.watermark!=='NOT_APPLIED'||(grant&&out.grantId!==grant))return fail(502,'INVALID_RESPONSE','The issuance outcome could not be confirmed.');
 return NextResponse.json(result.json,{status:200,headers:{...NO_STORE,'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}});
}
