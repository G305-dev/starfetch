/** M31 + M32 frontend contract/policy tests. Derived synthetic fixtures only. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {approvalAuthorization,matchesDecisionActor,singleActorDecisionConfirmed} from "../lib/admin-api/approval-authorization";
import {buildA2Query} from "../lib/admin-api/a2-query";
import {validateApproval} from "../lib/admin-api/a2-validate";
import {a7CheckerIntent,a7DecisionReceiptMatches,a7CheckerReplayIntent} from "../lib/admin-api/a7-checker-policy";
import {a7ApprovalReceiptMatches} from "../lib/admin-api/a7-approval-policy";
import {a89CheckerIntent,a89DecisionReceiptMatches} from "../lib/admin-api/a89-checker-policy";
import {canVerifyMoneyFlow051,hasIndependentVerification051} from "../lib/admin-api/money-flow-051-policy";
import {canVerifyWht070,hasIndependentWhtVerification070,canDecideWht070,whtVerificationReceiptMatches070} from "../lib/admin-api/wht-change-policy-070";
import {validA45Response} from "../lib/admin-api/a45-response";
import {a45Operation} from "../lib/admin-api/operations-a45";
const read=(p:string)=>JSON.parse(readFileSync(p,"utf8")).fixtures;
const f7=read("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json"),f89=read("tests/a89/contract-081/ADMIN_A8_A9_FIXTURES.json"),f45=read("tests/a45/contract-051/ADMIN_A4_A5_FIXTURES_0.5.1.json"),fw=read("tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json");
assert.equal(buildA2Query("approvals",{decisionMode:"SUPER_ADMIN_SINGLE_ACTOR"}).ok,true);
assert.equal(buildA2Query("approvals",{decisionMode:"UNKNOWN"}).ok,false);
const mode={decisionMode:"SUPER_ADMIN_SINGLE_ACTOR",authorizationMode:"SUPER_ADMIN_SINGLE_ACTOR_V1",authorizationPolicy:"SA-FULL-AUTHORITY-V1"};
const other="00000000-0000-4000-8000-000000000999",reason="Reviewed synthetic evidence for M32",bodyText=JSON.stringify({reason});
function single(a:any){return Object.assign(structuredClone(a),mode,{expiresAt:new Date(Date.now()+3600000).toISOString(),emergency:false});}
function binding(a:any){return {operation:"governance.approve",targetType:"admin_approval_request",targetId:a.id,targetVersion:a.version};}
function enable(a:any){a.viewer={...a.viewer,canApprove:true,canReject:true,canCancel:true,blockedReason:null,stepUp:{approve:binding(a),reject:{...binding(a),operation:"governance.reject"}}};return a;}
function decided(a:any){return {...structuredClone(a),status:"APPROVED",version:a.version+1,etag:`"${a.version+1}"`,checker:{kind:"STAFF",staffId:a.maker.staffId,displayName:"Synthetic actor"},decisionReason:reason,decidedAt:new Date().toISOString(),executedAt:new Date().toISOString(),viewer:{canApprove:false,canReject:false,canCancel:false,blockedReason:"NOT_PENDING"}};}
for(const key of ["requestTemplateApproval.202","requestNotificationSend.202","requestNotificationRetry.202","requestNotificationSettingsChange.202","requestCampaignApproval.202"]){
 const raw=f7[key].response.data,a=enable(single(raw)),actor=a.maker.staffId,perms=["approvals.read",a.requiredCheckerPermission];
 assert.equal(approvalAuthorization(a),"SUPER_ADMIN_SINGLE_ACTOR");
 assert.equal(validateApproval(a).ok,true);
 assert.equal(matchesDecisionActor(a,actor),true);
 assert.equal(matchesDecisionActor(a,other),false);
 assert.equal(matchesDecisionActor(raw,actor),false);
 for(const bad of [{authorizationMode:undefined},{authorizationPolicy:null},{emergency:true},{decisionMode:"MAKER_CHECKER"},{target:{...a.target,staffId:actor}}])assert.equal(matchesDecisionActor({...a,...bad},actor),false);
 const intent=a7CheckerIntent(a,"approve",actor,perms,a.etag,bodyText,true);assert.ok(intent,key);
 assert.equal(a7CheckerIntent(a,"approve",other,perms,a.etag,bodyText,true),null);
 assert.equal(a7CheckerIntent(a,"approve",actor,[],a.etag,bodyText,true),null);
 assert.equal(a7CheckerIntent({...a,viewer:{...a.viewer,canApprove:false}},"approve",actor,perms,a.etag,bodyText,true),null);
 assert.equal(a7CheckerIntent({...a,viewer:{...a.viewer,stepUp:{}}},"approve",actor,perms,a.etag,bodyText,true),null);
 const r=decided(a);assert.equal(a7DecisionReceiptMatches(r,intent),true);assert.equal(singleActorDecisionConfirmed(r,a,actor),true);
 assert.equal(a7DecisionReceiptMatches({...r,checker:{kind:"STAFF",staffId:other}},intent),false);
 assert.ok(a7CheckerReplayIntent(r,"approve",actor,perms,a.etag,bodyText,true));
 if(["NOTIFICATION_SEND","NOTIFICATION_RETRY","NOTIFICATION_SETTINGS_CHANGE"].includes(a.action))assert.equal(a7CheckerIntent(a,"approve",actor,perms,a.etag,bodyText,false),null,"existing delivery gate");
 const env=structuredClone(f7[key].response);Object.assign(env.data,mode);assert.equal(a7ApprovalReceiptMatches(a.action,env,a.target.id,`"${a.target.version}"`,actor,env.data.reason),true,key+" receipt");
}
for(const key of ["document_download","report_export","audit_export","general_settings","security_settings"]){
 const a=enable(single(f89["ApprovalDetail."+key].value)),actor=a.maker.staffId,perms=["approvals.read","documents.read",a.requiredCheckerPermission];
 const intent=a89CheckerIntent(a,"approve",actor,perms,a.etag,bodyText);assert.ok(intent,key);
 assert.equal(a89CheckerIntent(a,"approve",other,perms,a.etag,bodyText),null);
 const r={...decided(a),details:{action:a.action}};assert.equal(a89DecisionReceiptMatches(r,intent),true);
 assert.equal(a89DecisionReceiptMatches({...r,authorizationPolicy:null},intent),false);
}
const a=single(f45["requestInterestPaymentSettlement.202"].response.data),actor=a.maker.staffId,pending=f45["getMoneyFlowVerification.200.pending"].response,verified=structuredClone(f45["getMoneyFlowVerification.200.verified"].response);
const perms=["finance.read","money-flows.verify"];
assert.equal(canVerifyMoneyFlow051(pending,a,actor,perms),true);
assert.equal(canVerifyMoneyFlow051(pending,a,other,perms),false);
assert.equal(canVerifyMoneyFlow051(pending,a,actor,["finance.read"]),false);
verified.data.verification.verifiedByStaffId=actor;assert.equal(hasIndependentVerification051(verified,a,actor),true);
assert.equal(hasIndependentVerification051(verified,a,other),false);
const readOp=a45Operation("moneyFlowVerification")!;assert.equal(validA45Response(readOp,200,verified,{approvalRequestId:a.id}),false);
assert.equal(validA45Response(readOp,200,verified,{approvalRequestId:a.id},{},null,"",a),true);
assert.equal(validA45Response(readOp,200,verified,{approvalRequestId:a.id},{},null,"",{...a,authorizationPolicy:null}),false);
const w=enable(single(fw["requestWhtRemittanceChange.202.authorize"].body.response.data)),wa=w.maker.staffId,wp=structuredClone(fw["getMoneyFlowVerification.200.pending"].body.response),wv=structuredClone(fw["getMoneyFlowVerification.200.verified"].body.response);
Object.assign(wp.data,{approvalRequestId:w.id,action:w.action,requestVersion:w.version});Object.assign(wp.data.stepUp,{targetId:w.id,targetVersion:w.version});
Object.assign(wv.data,{approvalRequestId:w.id,action:w.action,requestVersion:w.version,requestPayloadHash:wp.data.requestPayloadHash});Object.assign(wv.data.verification,{approvalRequestId:w.id,action:w.action,targetType:w.target.type,targetId:w.target.id,targetVersion:w.target.version,makerStaffId:wa,verifiedByStaffId:wa,requestPayloadHash:wp.data.requestPayloadHash});
const wperms=["approvals.read","finance.read","money-flows.verify",w.requiredCheckerPermission];
assert.equal(canVerifyWht070(wp,w,wa,wperms),true);assert.equal(canVerifyWht070(wp,w,other,wperms),false);assert.equal(hasIndependentWhtVerification070(wv,w,wa),true);assert.equal(hasIndependentWhtVerification070(wv,w,other),false);
const receipt={data:wv.data.verification,meta:{requestId:"synthetic-m32"}},req={approvalRequestId:w.id,requestPayloadHash:wp.data.requestPayloadHash,reason:wv.data.verification.reason};
assert.equal(whtVerificationReceiptMatches070(receipt,w,wa,req),true);
assert.equal(validA45Response(a45Operation("moneyFlowVerify")!,201,receipt,{},req,null,"",w),true);
assert.equal(validA45Response(a45Operation("moneyFlowVerify")!,201,receipt,{},req),false);
const cap=structuredClone(fw["getCapabilities.200"].body.response);cap.data.viewer.staffId=wa;cap.data.permissions.push(...wperms.filter(x=>!cap.data.permissions.includes(x)));cap.data.actions[w.action]={request:true,decide:true,makerPermission:w.requiredMakerPermission,checkerPermission:w.requiredCheckerPermission,feature:"ENABLED"};
assert.equal(canDecideWht070(cap,w,wa,wperms,"approve",wv),true);
assert.equal(canDecideWht070(cap,w,wa,wperms,"approve",wp),false);
console.log("PASS M32/M31: five A7 and five A8/A9 actions, authority/actor/affected-party/permission/step-up and receipt checks, release negatives, finance and WHT verification.");
