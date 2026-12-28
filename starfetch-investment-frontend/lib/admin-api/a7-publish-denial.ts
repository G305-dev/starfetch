/** D-37 is unresolved: no path in this BFF can ever publish a campaign. */
import {NextResponse,type NextRequest} from "next/server";
import {adminBffHostDenial} from "@/lib/admin/host-policy";
import {NO_STORE,fail,sameOrigin,csrfVerdict} from "./bff";
import {a7TemplateSyntheticWriteAllowed} from "./a7-template-synthetic-gate";
import {validIdempotencyKey,validIfMatch} from "./a2-headers";
import {credentialCookieName} from "./cookies";
import {resolveClientIpFromHeaders} from "./client-ip";
import {callAdmin} from "./upstream";
import {validateA1Session} from "./session-a1";
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function matchCampaignPublish(method:string,s:readonly string[]){return method==="POST"&&s.length===3&&s[0]==="campaigns"&&UUID.test(s[1])&&s[2]==="publish"}
export async function denyCampaignPublish(req:NextRequest):Promise<NextResponse>{
 const host=req.headers.get("host"),denial=adminBffHostDenial(host,req.nextUrl.pathname);if(denial!==null)return new NextResponse(null,{status:denial,headers:NO_STORE});
 if(!a7TemplateSyntheticWriteAllowed(host)||process.env.ADMIN_CAMPAIGNS_ENABLED!=="approved-v1")return fail(503,"FEATURE_UNAVAILABLE","Campaign publication is disabled.");
 if(!resolveClientIpFromHeaders(req.headers,process.env).ok)return fail(503,"FEATURE_UNAVAILABLE","Admin integration unavailable.");if(!sameOrigin(req)||csrfVerdict(req)!=="ok")return fail(403,"FORBIDDEN","Security checks failed.");
 const cn=credentialCookieName("session"),credentialValue=cn?req.cookies.get(cn)?.value:undefined;if(!credentialValue)return fail(401,"UNAUTHENTICATED","Staff sign-in required.");
 if(req.nextUrl.search||!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type")??""))return fail(400,"VALIDATION_FAILED","Invalid request.");const length=Number(req.headers.get("content-length")??0);if(!Number.isFinite(length)||length<0||length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");const text=await req.text();if(new TextEncoder().encode(text).length>65536)return fail(413,"PAYLOAD_TOO_LARGE","Request too large.");let b:unknown;try{b=JSON.parse(text)}catch{return fail(400,"VALIDATION_FAILED","Invalid JSON.")}if(!b||typeof b!=="object"||Array.isArray(b)||Object.keys(b).length)return fail(400,"VALIDATION_FAILED","An empty body is required.");
 if(!validIdempotencyKey(req.headers.get("idempotency-key")))return fail(400,"IDEMPOTENCY_KEY_REQUIRED","A valid idempotency key is required.");const etag=validIfMatch(req.headers.get("if-match"));if(!etag||!/^"[1-9]\d{0,8}"$/.test(etag))return fail(428,"PRECONDITION_REQUIRED","Current version is required.");const token=req.headers.get("x-sf-step-up");if(!token||token.length<8||token.length>4096||/[\s,]/.test(token))return fail(403,"STEP_UP_REQUIRED","Re-authentication is required.");
 const session=await callAdmin({operation:"session",credentialValue,activity:"passive",requestHeaders:req.headers});if(!session.ok)return fail(401,"UNAUTHENTICATED","An MFA-verified staff session is required.");const checked=validateA1Session(session.json);if(!checked.ok||!checked.session.permissions.includes("campaigns.publish"))return fail(403,"FORBIDDEN","Campaign publication permission is required.");
 // The token is NOT consumed or validated here: publication is denied regardless.
 return NextResponse.json({error:{code:"ACTION_BLOCKED",message:"Campaign publication is blocked while the D-37 consent standard is unresolved.",context:{blockers:["MARKETING_DELIVERY_BLOCKED"]}}},{status:422,headers:NO_STORE});
}
