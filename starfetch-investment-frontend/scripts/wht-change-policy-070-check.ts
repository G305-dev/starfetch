/** Fixture-derived synthetic tests of unconnected WHT maker/receipt helpers. */
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {canRequestWhtChange070,whtChangeReceiptMatches070,whtRequiresIndependentVerification070,canVerifyWht070,hasIndependentWhtVerification070} from "../lib/admin-api/wht-change-policy-070";
import {WHT_ACTIONS,type WhtAction} from "../lib/admin-api/wht-070-contract";
const all=JSON.parse(readFileSync("tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json","utf8")).fixtures;
const fixture=(name:string)=>structuredClone(all[name].body.response);
const actor="00000000-0000-4000-8000-000000000901";
const cap=fixture("getCapabilities.200");cap.data.permissions.push("finance.wht.prepare");
for(const [name,p] of Object.entries(WHT_ACTIONS))cap.data.actions[name]={request:true,decide:false,makerPermission:p.maker,checkerPermission:p.checker,feature:"ENABLED"};
const draft=fixture("getWhtRemittanceBatch.200.draft"),posted=fixture("getWhtRemittanceBatch.200.posted"),authorized=structuredClone(draft);authorized.data.status="AUTHORIZED";authorized.data.version=2;authorized.data.etag='"2"';
for(const a of Object.keys(WHT_ACTIONS) as WhtAction[]){authorized.data.stepUp[a].targetVersion=2;authorized.data.availableActions[a]={state:"UNAVAILABLE",requiredPermission:"finance.wht.prepare",blockers:[]}}
authorized.data.availableActions.WHT_REMITTANCE_SETTLE={state:"AVAILABLE",requiredPermission:"finance.wht.prepare",blockers:[],checkerPermission:"transactions.settle.verify"};
authorized.data.availableActions.WHT_REMITTANCE_CANCEL={state:"AVAILABLE",requiredPermission:"finance.wht.prepare",blockers:[],checkerPermission:"finance.wht.approve"};
for(const [action,detail] of [["WHT_REMITTANCE_AUTHORIZE",draft],["WHT_REMITTANCE_SETTLE",authorized],["WHT_REMITTANCE_CANCEL",draft],["WHT_REMITTANCE_CORRECTION",posted]] as const){
 assert.equal(canRequestWhtChange070(cap,detail,actor,["finance.wht.prepare"],action),true,action);
 assert.equal(canRequestWhtChange070(cap,detail,actor,[],action),false,`${action}:permission`);
 const wrong=structuredClone(detail);wrong.data.stepUp[action].targetVersion++;assert.equal(canRequestWhtChange070(cap,wrong,actor,["finance.wht.prepare"],action),false,`${action}:version`);
 const blocked=structuredClone(detail);blocked.data.availableActions[action].blockers=["POLICY_NOT_CONFIGURED"];assert.equal(canRequestWhtChange070(cap,blocked,actor,["finance.wht.prepare"],action),false,`${action}:blocker`);
 const c=structuredClone(cap);c.data.actions[action].checkerPermission="finance.read";assert.equal(canRequestWhtChange070(c,detail,actor,["finance.wht.prepare"],action),false,`${action}:checker`);
}
for(const [fixtureName,detail] of [["requestWhtRemittanceChange.202.authorize",draft],["requestWhtRemittanceChange.202.settle",authorized],["requestWhtRemittanceChange.202.correction",posted]] as const){
 const item=all[fixtureName].body;assert.equal(whtChangeReceiptMatches070(item.response,detail,actor,item.request.body),true,fixtureName);
 const forged=structuredClone(item.response);forged.data.details.amountMinor="1";assert.equal(whtChangeReceiptMatches070(forged,detail,actor,item.request.body),false,fixtureName+":amount");
 const forgedTarget=structuredClone(item.response);forgedTarget.data.target.version++;assert.equal(whtChangeReceiptMatches070(forgedTarget,detail,actor,item.request.body),false,fixtureName+":version");
}
const cancelBody={action:"WHT_REMITTANCE_CANCEL",reason:"Schedule was incorrect",reasonCode:"SCHEDULE_ERROR"};const cancel=fixture("requestWhtRemittanceChange.202.authorize");cancel.data.action=cancelBody.action;cancel.data.reason=cancelBody.reason;cancel.data.details.action=cancelBody.action;cancel.data.details.toStatus="CANCELLED";cancel.data.details.reasonCode=cancelBody.reasonCode;
assert.equal(whtChangeReceiptMatches070(cancel,draft,actor,cancelBody),true,"derived cancellation");
const approval=fixture("requestWhtRemittanceChange.202.authorize").data;
const status=fixture("getMoneyFlowVerification.200.verified");status.data.action=approval.action;status.data.verification.action=approval.action;status.data.verification.targetType=approval.target.type;status.data.verification.targetId=approval.target.id;status.data.verification.targetVersion=approval.target.version;
const checker="00000000-0000-4000-8000-000000000902",verifier=status.data.verification.verifiedByStaffId;
assert.equal(hasIndependentWhtVerification070(status,approval,checker),true);assert.equal(hasIndependentWhtVerification070(status,approval,actor),false);assert.equal(hasIndependentWhtVerification070(status,approval,verifier),false);
const stale=structuredClone(status);stale.data.verification.requestPayloadHash="a".repeat(64);assert.equal(hasIndependentWhtVerification070(stale,approval,checker),false);
const pending=fixture("getMoneyFlowVerification.200.pending");pending.data.action=approval.action;pending.data.approvalRequestId=approval.id;pending.data.requestVersion=approval.version;pending.data.stepUp.targetId=approval.id;pending.data.stepUp.targetVersion=approval.version;
assert.equal(canVerifyWht070(pending,approval,verifier,["approvals.read","finance.read","money-flows.verify"]),true);assert.equal(canVerifyWht070(pending,approval,actor,["approvals.read","finance.read","money-flows.verify"]),false);assert.equal(canVerifyWht070(pending,approval,verifier,["finance.read"]),false);
assert.equal(whtRequiresIndependentVerification070("WHT_REMITTANCE_AUTHORIZE"),true);assert.equal(whtRequiresIndependentVerification070("WHT_REMITTANCE_CORRECTION"),true);assert.equal(whtRequiresIndependentVerification070("WHT_REMITTANCE_SETTLE"),false);assert.equal(whtRequiresIndependentVerification070("WHT_REMITTANCE_CANCEL"),false);
console.log("PASS — four WHT maker policies, receipt bindings and independent verification; official 0.7 fixtures and derived synthetic cancellation. Pure functions only; no request or approval is enabled.");
