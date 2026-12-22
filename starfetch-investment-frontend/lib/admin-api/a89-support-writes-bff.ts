import {isA89SupportInProcess} from "./a89-support-inprocess";
/** Non-delivery support mutations, intentionally limited to isolated development. */
import {NextResponse,type NextRequest} from 'next/server';
import {adminBffHostDenial,STAFF_CSRF_HEADER} from '@/lib/admin/host-policy';
import {NO_STORE,fail,sameOrigin,csrfVerdict} from './bff';
import {callAdmin,readBackendBase,readReleaseGates,readSigningMaterial} from './upstream';
import {resolveClientIpFromHeaders} from './client-ip';
import {credentialCookieName} from './cookies';
import {validateA1Session} from './session-a1';
import {validIfMatch,validIdempotencyKey} from './a2-headers';
import {validSchema67} from './a67-schema-validate';
import {A89_READ_SCHEMAS} from './a89-reads-contract';
import {supportWriteMatch} from './a89-support-writes';
const schemas=A89_READ_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema67>[3]>;
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const valid=(name:string,v:unknown)=>validSchema67({$ref:`#/components/schemas/${name}`},v,0,schemas);
export async function handleA89SupportWrite(req:NextRequest,segments:readonly string[],transport?:typeof fetch):Promise<NextResponse>{
 const host=req.headers.get('host');const denied=adminBffHostDenial(host,req.nextUrl.pathname);if(denied!==null)return new NextResponse(null,{status:denied,headers:NO_STORE});
 const found=supportWriteMatch(req.method,segments);if(!found)return fail(404,'RESOURCE_NOT_FOUND','Unknown operation.');const {op,id}=found;
 // Reply can create an A7 outbox event; HTTP can never inject this test transport.
 if(found.key==='responses'&&!isA89SupportInProcess(transport))return fail(503,'FEATURE_UNAVAILABLE','Replies require delivery-incapable isolated testing.');
 if(transport&&!isA89SupportInProcess(transport))return fail(503,'FEATURE_UNAVAILABLE','Invalid isolated transport.');
 const backend=readBackendBase();
 if(process.env.NODE_ENV!=='development'||process.env.ADMIN_A89_TEST_SUPPORT_WRITES_ENABLED!=='approved-v1'||process.env.ADMIN_A4A5_READ_ONLY_ENABLED!==undefined||process.env.ADMIN_SUPPORT_ENABLED!=='approved-v1'||process.env.ADMIN_STAFF_GOVERNANCE_ENABLED!=='approved-v1'||!readReleaseGates().ok||!readSigningMaterial().ok||!backend.ok||new URL(backend.base).hostname!=='127.0.0.1'||host?.split(':')[0]!=='admin.a45.test')return fail(503,'FEATURE_UNAVAILABLE','Support changes are restricted to isolated testing.');
 if(!resolveClientIpFromHeaders(req.headers,process.env).ok)return fail(503,'FEATURE_UNAVAILABLE','Admin integration unavailable.');
 if(!sameOrigin(req))return fail(403,'ORIGIN_REJECTED','Invalid request origin.');if(csrfVerdict(req)!=='ok')return fail(403,'CSRF_REJECTED','Security token required.');
 const cookie=credentialCookieName('session'),credentialValue=cookie?req.cookies.get(cookie)?.value:undefined;if(!credentialValue)return fail(401,'UNAUTHENTICATED','Staff sign-in required.');
 if(req.nextUrl.search||!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')??''))return fail(400,'VALIDATION_FAILED','Invalid request.');
 const length=Number(req.headers.get('content-length')??0);if(!Number.isFinite(length)||length<0||length>65536)return fail(413,'PAYLOAD_TOO_LARGE','Request too large.');
 const text=await req.text();if(new TextEncoder().encode(text).length>65536)return fail(413,'PAYLOAD_TOO_LARGE','Request too large.');let body:unknown;try{body=JSON.parse(text)}catch{return fail(400,'VALIDATION_FAILED','Invalid JSON.');}
 if(!row(body)||!valid(op.schema,body)||('reason' in body&&(typeof body.reason!=='string'||body.reason!==body.reason.trim()||body.reason.trim().length<8)))return fail(400,'VALIDATION_FAILED','Support details are invalid.');
 const key=validIdempotencyKey(req.headers.get('idempotency-key'));if(!key)return fail(400,'IDEMPOTENCY_KEY_REQUIRED','A valid idempotency key is required.');
 let etag:string|undefined;if(op.match){etag=validIfMatch(req.headers.get('if-match'))??undefined;if(!etag||!/^"(?:0|[1-9]\d{0,8})"$/.test(etag))return fail(428,'PRECONDITION_REQUIRED','The current version is required.');}
 const args={credentialValue,activity:'passive' as const,requestHeaders:req.headers,fetchImpl:transport};const sess=await callAdmin({operation:'session',...args});if(!sess.ok)return fail(401,'UNAUTHENTICATED','An MFA-verified staff session is required.');const actor=validateA1Session(sess.json);
 if(!actor.ok||!actor.session.permissions.includes(op.permission))return fail(403,'FORBIDDEN','Support permission is required.');
 const current=await callAdmin({operation:'a89.read.getSupportTicket',params:{ticketId:id},...args});
 if(!current.ok||current.status!==200||!row(current.json)||!row(current.json.data)||!valid('SupportTicketDetail',current.json.data))return fail(503,'FEATURE_UNAVAILABLE','The current ticket could not be confirmed.');
 const d=current.json.data;if(d.id!==id||typeof d.version!=='number'||d.etag!==`"${d.version}"`||(etag&&etag!==d.etag)||!row(d.availableActions)||!row(d.availableActions[op.action]))return fail(409,'RESOURCE_VERSION_STALE','The ticket or available action changed; reload it.');
 const a=d.availableActions[op.action] as Record<string,unknown>;if(a.state!=='AVAILABLE'||a.requiredPermission!==op.permission||!Array.isArray(a.blockers)||a.blockers.length!==0)return fail(403,'FORBIDDEN','The action is not available.');
 const result=await callAdmin({operation:op.id,params:{ticketId:id},body:text,credentialValue,csrfToken:req.headers.get(STAFF_CSRF_HEADER)??undefined,idempotencyKey:key,ifMatch:etag,activity:'interactive',requestHeaders:req.headers,fetchImpl:transport});
 if(!result.ok){if(!result.upstream)return fail(504,'UPSTREAM_UNREACHABLE','The outcome is unknown; inspect the ticket before retrying.');const st=result.upstream.status;if([400,401,403,404,409,422,428,503].includes(st))return fail(st,'ADMIN_REQUEST_FAILED','The support change could not be completed.');return fail(502,'INVALID_RESPONSE','The outcome could not be confirmed.');}
 if(result.status!==op.status||!row(result.json)||!valid('Meta',result.json.meta)||!row(result.json.data)||!valid(op.response,result.json.data))return fail(502,'INVALID_RESPONSE','The outcome could not be confirmed; inspect the ticket before retrying.');
 const receipt=result.json.data;
 if(found.key==='responses'){
  const t=receipt.ticket,m=receipt.message;if(!row(t)||!row(m)||t.id!==id||typeof t.version!=='number'||t.version!==d.version+1||t.etag!==`"${t.version}"`||m.authorKind!=='STAFF'||m.authorStaffId!==actor.session.staffId||m.body!==body.body||(body.status!==undefined&&t.status!==body.status)||receipt.notification!=='NOT_PRODUCED')return fail(502,'INVALID_RESPONSE','The reply outcome could not be confirmed.');
  return NextResponse.json(result.json,{status:op.status,headers:NO_STORE});
 }
 if(op.match){if(receipt.id!==id||typeof receipt.version!=='number'||receipt.version!==d.version+1||receipt.etag!==`"${receipt.version}"`)return fail(502,'INVALID_RESPONSE','The outcome could not be confirmed.');if(found.key==='assign'&&receipt.assigneeStaffId!==body.assigneeStaffId)return fail(502,'INVALID_RESPONSE','The outcome could not be confirmed.');if(found.key==='escalate'&&(receipt.status!=='ESCALATED'||receipt.escalationLevel!==body.level))return fail(502,'INVALID_RESPONSE','The outcome could not be confirmed.');}else if(receipt.ticketId!==id||receipt.authorStaffId!==actor.session.staffId||receipt.body!==body.body)return fail(502,'INVALID_RESPONSE','The outcome could not be confirmed.');
 return NextResponse.json(result.json,{status:op.status,headers:NO_STORE});
}
