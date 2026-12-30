import {matchesDecisionActor} from "./approval-authorization";
/**
 * Closed in-memory test transport. No socket, fetch, dispatch queue or provider.
 * The HTTP gateway never constructs one; callers must explicitly inject an instance.
 * It consumes caller-provided records rather than importing fixture data and never
 * acts as a fallback for a failed network request.
 */
import {createHash,createHmac,timingSafeEqual} from "node:crypto";
import {readSigningMaterial} from "./upstream";
type Row=Record<string,unknown>;
const row=(x:unknown):x is Row=>!!x&&typeof x==="object"&&!Array.isArray(x);
const instances=new WeakSet<Function>();
export function isA7InProcessTransport(f:unknown):f is typeof fetch{return typeof f==="function"&&instances.has(f)}
export function createA7InProcessTransport(seed:{approval:Row;session:Row;stepUpToken:string;authorizedBody:string}):typeof fetch{
 if(process.env.NODE_ENV!=="development")throw Error("In-process test transport requires development mode.");
 let approval=structuredClone(seed.approval);const session=structuredClone(seed.session),ledger=new Map<string,{body:string;response:Row}>(),digest=(x:string)=>createHash("sha256").update(x).digest("hex");let spent=false;
 const transport=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(String(input)),h=new Headers(init?.headers),method=String(init?.method??"GET"),body=typeof init?.body==="string"?init.body:"",signing=readSigningMaterial();
  const bad=(status:number,code:string)=>Response.json({error:{code,message:"Request refused."}},{status});
  if(!signing.ok||h.get("x-sf-admin-key-id")!==signing.material.keyId||h.get("cookie")!=="__Host-sf_admin_session=stage0-session")return bad(403,"FORBIDDEN");
  const opt=(key:string)=>h.has(key)?digest(h.get(key)!):"-",canonical=["SF-ADMIN-HMAC-V1",h.get("x-sf-admin-key-id"),method,url.pathname,url.search.slice(1),h.get("x-sf-admin-timestamp"),h.get("x-sf-admin-nonce"),digest(body),h.get("x-sf-admin-client-ip"),h.get("x-request-id"),h.get("x-sf-admin-activity"),digest("session:stage0-session"),opt("x-csrf-token"),opt("x-sf-step-up"),opt("if-match"),opt("idempotency-key")].join("\n")+"\n";
  const expected=Buffer.from("v1="+createHmac("sha256",signing.material.key).update(canonical).digest("hex")),received=Buffer.from(h.get("x-sf-admin-signature")??"");if(received.length!==expected.length||!timingSafeEqual(received,expected))return bad(403,"FORBIDDEN");
  if(method==="GET"&&url.pathname.endsWith("/auth/session"))return Response.json({data:structuredClone(session)});
  const id=approval.id;if(typeof id!=="string")return bad(404,"NOT_FOUND");
  if(method==="GET"&&url.pathname.endsWith(`/approvals/${id}`))return Response.json({data:structuredClone(approval)});
  if(method!=="POST"||!url.pathname.endsWith(`/approvals/${id}/approve`))return bad(404,"NOT_FOUND");
  const key=h.get("idempotency-key"),actor=session.staffId;if(!key||typeof actor!=="string")return bad(403,"FORBIDDEN");const previous=ledger.get(`${actor}:${key}`);if(previous)return previous.body===body?Response.json({data:structuredClone(previous.response)}):bad(422,"IDEMPOTENCY_KEY_REUSED");
  if(approval.status!=="PENDING"||approval.etag!==h.get("if-match"))return bad(409,"RESOURCE_VERSION_STALE");
  if(!row(approval.maker)||!matchesDecisionActor(approval,actor)||!Array.isArray(session.permissions)||!session.permissions.includes(approval.requiredCheckerPermission)||session.mfaVerified!==true||!row(approval.viewer)||approval.viewer.canApprove!==true)return bad(403,"FORBIDDEN");
  if(spent||h.get("x-sf-step-up")!==seed.stepUpToken||body!==seed.authorizedBody)return bad(403,"STEP_UP_INVALID");
  let parsed:unknown;try{parsed=JSON.parse(body)}catch{return bad(400,"VALIDATION_FAILED")}if(!row(parsed))return bad(400,"VALIDATION_FAILED");spent=true;
  const next=structuredClone(approval);next.status="APPROVED";next.version=Number(approval.version)+1;next.etag=`"${next.version}"`;next.checker={kind:"STAFF",staffId:actor,displayName:"Test checker"};next.decisionReason=typeof parsed.reason==="string"?parsed.reason:null;next.decidedAt=new Date().toISOString();next.executedAt=next.decidedAt;if(row(next.viewer)){next.viewer.canApprove=false;next.viewer.canReject=false;next.viewer.canCancel=false}approval=next;ledger.set(`${actor}:${key}`,{body,response:structuredClone(next)});return Response.json({data:structuredClone(next)});
 }) as typeof fetch;instances.add(transport);return transport;
}
