/** Derived synthetic 0.7 receipt and permissions tests. No verification is posted. */
import {readFileSync} from "node:fs";import assert from "node:assert/strict";
import {canVerifyWht070,whtVerificationReceiptMatches070} from "../lib/admin-api/wht-change-policy-070";
import {validA45Response} from "../lib/admin-api/a45-response";import {a45Operation} from "../lib/admin-api/operations-a45";
const f=JSON.parse(readFileSync("tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json","utf8")).fixtures;
const approval=structuredClone(f["requestWhtRemittanceChange.202.authorize"].body.response.data), status=structuredClone(f["getMoneyFlowVerification.200.pending"].body.response);
Object.assign(status.data,{approvalRequestId:approval.id,action:approval.action,requestVersion:approval.version});Object.assign(status.data.stepUp,{targetId:approval.id,targetVersion:approval.version});
const verified=structuredClone(f["getMoneyFlowVerification.200.verified"].body.response.data.verification),actor=verified.verifiedByStaffId;
Object.assign(verified,{approvalRequestId:approval.id,action:approval.action,targetType:approval.target.type,targetId:approval.target.id,targetVersion:approval.target.version,makerStaffId:approval.maker.staffId,requestPayloadHash:status.data.requestPayloadHash});
const body={approvalRequestId:approval.id,requestPayloadHash:verified.requestPayloadHash,reason:verified.reason},receipt={data:verified,meta:{requestId:"synthetic-receipt"}},permissions=["approvals.read","finance.read","money-flows.verify"];
assert.equal(canVerifyWht070(status,approval,actor,permissions),true);assert.equal(canVerifyWht070(status.data,approval,actor,permissions),true,"unwrapped client status");
for(const p of permissions)assert.equal(canVerifyWht070(status,approval,actor,permissions.filter(x=>x!==p)),false,`missing ${p}`);
for(const patch of [{canVerify:false},{blockers:["VERIFICATION_NOT_APPLICABLE"]},{requestVersion:approval.version+1}]){const bad=structuredClone(status);Object.assign(bad.data,patch);assert.equal(canVerifyWht070(bad,approval,actor,permissions),false)}
assert.equal(canVerifyWht070(status,approval,approval.maker.staffId,permissions),false);
const op=a45Operation("moneyFlowVerify");assert.ok(op);assert.equal(validA45Response(op,201,receipt,{},body),true);assert.equal(whtVerificationReceiptMatches070(receipt,approval,actor,body),true);
for(const [key,value] of Object.entries({action:"WHT_REMITTANCE_CORRECTION",targetId:"00000000-0000-4000-8000-000000000999",targetVersion:99,requestPayloadHash:"a".repeat(64),makerStaffId:actor,verifiedByStaffId:approval.maker.staffId})){const bad=structuredClone(receipt);bad.data[key]=value;assert.equal(whtVerificationReceiptMatches070(bad,approval,actor,body),false,key)}
assert.equal(whtVerificationReceiptMatches070(receipt,approval,approval.maker.staffId,body),false);assert.equal(whtVerificationReceiptMatches070(receipt,approval,actor,{...body,reason:"Different review reason"}),false);
console.log("PASS — synthetic WHT 0.7 verification response schema, reviewed target/actor/hash/reason binding, unwrapped status and independent permission/eligibility negatives. No POST or Approval Center workflow tested.");
