import {isMakerDecisionMode} from "./approval-authorization";
import {isA89CheckerInProcess} from './a89-checker-inprocess';
import {a89SyntheticMakerAllowed} from './a89-synthetic-maker-gate';
import {a89CheckerIntent,type A89CheckedIntent} from './a89-checker-policy';
import {isA89StepUpOperation} from "./a89-step-up-policy";
import {isA7InProcessTransport} from "./a7-inprocess-transport";
/** Signed authoritative action lookup before generic approval and verification writes.
 * WHT writes are default-off, development-only and require an explicitly isolated
 * synthetic backend. The backend must enforce transaction-bound step-up and actor
 * permissions again at commit; these preflight checks cannot close a race.
 */
import {callAdmin} from "./upstream";
import {a7TemplateSyntheticWriteAllowed} from "./a7-template-synthetic-gate";
import {isA7ApprovalAction} from "./a7-approval-metadata";
import {a7CheckerIntent,a7CheckerReplayIntent,type A7DecisionKind,type A7CheckedIntent} from "./a7-checker-policy";
import {validateA1Session} from "./session-a1";
import {A45_UUID} from "./operations-a45";
import {whtApprovalSyntheticWriteAllowed} from "./wht-synthetic-gate";
import {isWhtAction} from "./wht-070-contract";
import {canVerifyWht070,canDecideWht070,whtRequiresIndependentVerification070} from "./wht-change-policy-070";
import {validOperationalResponse} from "./operational-contract-validate";
import {validateApproval} from "./a2-validate";
type Verdict={ok:true;a89?:A89CheckedIntent;a7?:A7CheckedIntent;whtVerification?:{approval:unknown;actor:string;body:unknown};whtDecision?:{approval:unknown;actor:string;kind:A7DecisionKind;bodyText:string}}|{ok:false;status:403|409|502|503;code:"INVALID_RESPONSE"|"FEATURE_UNAVAILABLE"|"FORBIDDEN"|"RESOURCE_VERSION_STALE";message:string};
const failure:Verdict={ok:false,status:503,code:"FEATURE_UNAVAILABLE",message:"The approval action could not be confirmed. No change was sent."};
export async function guardWhtApprovalWrite(approvalId:string|undefined,credentialValue:string,requestHeaders:Headers,source:"approval"|"verification"="approval",decision?:{kind:A7DecisionKind|"verify";etag:string;bodyText:string;transport?:typeof fetch}):Promise<Verdict>{
 if(!approvalId||!A45_UUID.test(approvalId))return failure;
 const result=source==="approval"
  ?await callAdmin({operation:"approval",params:{approvalId},credentialValue,activity:"passive",requestHeaders,fetchImpl:decision?.transport})
  :await callAdmin({operation:"moneyFlowVerification",params:{approvalRequestId:approvalId},credentialValue,activity:"passive",requestHeaders,fetchImpl:decision?.transport});
 if(!result.ok||result.status!==200||!result.json||typeof result.json!=="object"||Array.isArray(result.json))return failure;
 const data=(result.json as {data?:unknown}).data;
 if(!data||typeof data!=="object"||Array.isArray(data))return failure;
 const a=data as {id?:unknown;approvalRequestId?:unknown;action?:unknown};
 const actualId=source==="approval"?a.id:a.approvalRequestId;
 if(typeof actualId!=="string"||actualId.toLowerCase()!==approvalId.toLowerCase()||typeof a.action!=="string"||!/^[A-Z][A-Z0-9_]{0,63}$/.test(a.action))return {ok:false,status:502,code:"INVALID_RESPONSE",message:"The approval action could not be confirmed. No change was sent."};
 if(a.action.startsWith("WHT_REMITTANCE_")){
  if(!decision||decision.transport||!isWhtAction(a.action)||!whtApprovalSyntheticWriteAllowed(requestHeaders.get("host")))return {ok:false,status:503,code:"FEATURE_UNAVAILABLE",message:"WHT writes are restricted to isolated synthetic testing."};
  const args={credentialValue,activity:"passive" as const,requestHeaders};
  const [approvalResult,sessionResult]=await Promise.all([source==="approval"?Promise.resolve(result):callAdmin({operation:"approval",params:{approvalId},...args}),callAdmin({operation:"session",...args})]);
  if(!approvalResult.ok||!sessionResult.ok||!approvalResult.json||typeof approvalResult.json!=="object")return failure;
  const approval=(approvalResult.json as {data?:unknown}).data,validated=validateApproval(approval),session=validateA1Session(sessionResult.json);
  if(!validated.ok||!session.ok||validated.value.id!==approvalId||String(validated.value.action)!==a.action)return failure;
  const target=validated.value.target;
  if(!target||target.type!=="wht_remittance_batch"||!target.id)return failure;
  const batch=await callAdmin({operation:"a45ops.getWhtRemittanceBatch",params:{batchId:target.id},...args});
  if(!batch.ok||!validOperationalResponse("a45","getWhtRemittanceBatch",200,batch.json)||!batch.json||typeof batch.json!=="object")return failure;
  const b=(batch.json as {data?:unknown}).data;
  if(!b||typeof b!=="object"||(b as {id?:unknown}).id!==target.id||(b as {version?:unknown}).version!==target.version||(b as {policyBasis?:unknown}).policyBasis!=="SYNTHETIC_TEST_ONLY"||(b as {releaseDecisionId?:unknown}).releaseDecisionId!==null)return failure;
  if(source==="verification"&&decision.kind==="verify"){
   let body:unknown;try{body=JSON.parse(decision.bodyText)}catch{return failure}
   if(!body||typeof body!=="object"||Array.isArray(body)||(body as {requestPayloadHash?:unknown}).requestPayloadHash!==(data as {requestPayloadHash?:unknown}).requestPayloadHash||!canVerifyWht070(result.json,approval,session.session.staffId,session.session.permissions))return {ok:false,status:403,code:"FORBIDDEN",message:"Verification is not eligible for this request."};
   return {ok:true,whtVerification:{approval,actor:session.session.staffId,body}};
  }
  if(source!=="approval"||decision.kind==="verify"||decision.etag!==validated.value.etag)return failure;
  const actor=session.session.staffId,permissions=session.session.permissions;
  if(decision.kind==="cancel"){
   const v=validated.value;if(!permissions.includes("approvals.read")||v.status!=="PENDING"||!isMakerDecisionMode(v)||v.checker!==null||v.maker?.staffId!==actor||v.viewer?.canCancel!==true)return {ok:false,status:403,code:"FORBIDDEN",message:"Cancellation is not eligible for this request."};
  }else{
   const capability=await callAdmin({operation:"capabilities",...args});if(!capability.ok)return failure;
   let verification:unknown=undefined;
   if(decision.kind==="approve"&&whtRequiresIndependentVerification070(a.action)){if(!permissions.includes("finance.read"))return {ok:false,status:403,code:"FORBIDDEN",message:"Finance read permission is required for verification status."};const check=await callAdmin({operation:"moneyFlowVerification",params:{approvalRequestId:approvalId},...args});if(!check.ok)return failure;verification=check.json;}
   if(!canDecideWht070(capability.json,approval,actor,permissions,decision.kind,verification))return {ok:false,status:403,code:"FORBIDDEN",message:"Decision is not eligible for this request."};
  }
  return {ok:true,whtDecision:{approval,actor,kind:decision.kind,bodyText:decision.bodyText}};
 }
 // Delivery-capable actions may run only against an explicit socket-free test service.
 if(source==="approval"&&isA89StepUpOperation(`governance.request.${a.action}`)){
  if(!decision||decision.kind==='verify'||!isA89CheckerInProcess(decision.transport)||process.env.ADMIN_A89_TEST_CHECKER_ENABLED!=='approved-v1'||!a89SyntheticMakerAllowed(requestHeaders.get('host')))return {ok:false,status:503,code:'FEATURE_UNAVAILABLE',message:'A8/A9 decisions require delivery-disabled isolated testing.'};
  const session=await callAdmin({operation:'session',credentialValue,activity:'passive',requestHeaders,fetchImpl:decision.transport});if(!session.ok)return {ok:false,status:403,code:'FORBIDDEN',message:'An MFA-verified staff session is required.'};const actor=validateA1Session(session.json);
  if(!actor.ok)return {ok:false,status:403,code:'FORBIDDEN',message:'An MFA-verified staff session is required.'};
  const intent=a89CheckerIntent(data,decision.kind,actor.session.staffId,actor.session.permissions,decision.etag,decision.bodyText);
  if(!intent)return {ok:false,status:409,code:'RESOURCE_VERSION_STALE',message:'The approval, review, version or eligibility could not be confirmed.'};
  return {ok:true,a89:intent};
 }
 // A7 template decisions and cancellation are not yet secured end-to-end.
 // Classify on the authoritative signed lookup: never trust a browser-supplied action.
 if(source==="approval" && isA7ApprovalAction(a.action)){
  if(!decision||decision.kind==="verify"||!a7TemplateSyntheticWriteAllowed(requestHeaders.get("host"))||(a.action==="CAMPAIGN_APPROVE"&&process.env.ADMIN_CAMPAIGNS_ENABLED!=="approved-v1"))return {ok:false,status:503,code:"FEATURE_UNAVAILABLE",message:"A7 decisions are restricted to isolated testing."};
  const session=await callAdmin({operation:"session",credentialValue,activity:"passive",requestHeaders,fetchImpl:decision?.transport});if(!session.ok)return {ok:false,status:403,code:"FORBIDDEN",message:"An MFA-verified staff session is required."};const actor=validateA1Session(session.json);if(!actor.ok)return {ok:false,status:403,code:"FORBIDDEN",message:"An MFA-verified staff session is required."};
  const intent=a7CheckerIntent(data,decision.kind,actor.session.staffId,actor.session.permissions,decision.etag,decision.bodyText,isA7InProcessTransport(decision.transport))??a7CheckerReplayIntent(data,decision.kind,actor.session.staffId,actor.session.permissions,decision.etag,decision.bodyText,isA7InProcessTransport(decision.transport));if(!intent)return {ok:false,status:409,code:"RESOURCE_VERSION_STALE",message:"The approval, viewer permission or available decision could not be confirmed."};
  return {ok:true,a7:intent};
 }
 return {ok:true};
}
