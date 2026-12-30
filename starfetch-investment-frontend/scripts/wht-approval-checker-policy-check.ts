/** No write is enabled: candidate 0.7 checker authorization predicate tests. */
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {canDecideWht070} from "../lib/admin-api/wht-change-policy-070";
import {WHT_ACTIONS} from "../lib/admin-api/wht-070-contract";
const f=JSON.parse(readFileSync("tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json","utf8")).fixtures;
const checker="00000000-0000-4000-8000-000000000902",maker="00000000-0000-4000-8000-000000000901";
const names={WHT_REMITTANCE_AUTHORIZE:"requestWhtRemittanceChange.202.authorize",WHT_REMITTANCE_SETTLE:"requestWhtRemittanceChange.202.settle",WHT_REMITTANCE_CANCEL:"requestWhtRemittanceChange.202.authorize",WHT_REMITTANCE_CORRECTION:"requestWhtRemittanceChange.202.correction"};
for(const [action,name] of Object.entries(names)){
 const a=structuredClone(f[name].body.response.data),p=WHT_ACTIONS[action as keyof typeof WHT_ACTIONS];a.action=action;a.details.action=action;a.requiredMakerPermission=p.maker;a.requiredCheckerPermission=p.checker;
 if(action==="WHT_REMITTANCE_CANCEL"){a.details.toStatus="CANCELLED";a.details.reasonCode="SCHEDULE_ERROR"}
 const binding=(k:string)=>({operation:"governance."+k,targetType:"admin_approval_request",targetId:a.id,targetVersion:a.version});a.viewer={canApprove:true,canReject:true,canCancel:false,blockedReason:null,stepUp:{approve:binding("approve"),reject:binding("reject")}};
 const cap=structuredClone(f["getCapabilities.200"].body.response);cap.data.viewer.staffId=checker;cap.data.permissions.push("approvals.read",p.checker);cap.data.actions[action]={request:false,decide:true,makerPermission:p.maker,checkerPermission:p.checker,feature:"ENABLED"};
 const verified=structuredClone(f["getMoneyFlowVerification.200.verified"].body.response);Object.assign(verified.data,{approvalRequestId:a.id,action,requestVersion:a.version});Object.assign(verified.data.verification,{approvalRequestId:a.id,action,targetType:a.target.type,targetId:a.target.id,targetVersion:a.target.version,makerStaffId:a.maker.staffId});
 const perms=["approvals.read","finance.read",p.checker];assert.equal(canDecideWht070(cap,a,checker,perms,"reject"),true,action+" reject");assert.equal(canDecideWht070(cap,a,checker,perms,"approve",verified),true,action+" approve");
 assert.equal(canDecideWht070(cap,a,maker,perms,"reject"),false,action+" maker");assert.equal(canDecideWht070(cap,a,checker,[],"reject"),false,action+" permission");
 const changed=structuredClone(a);changed.viewer.stepUp.approve.targetVersion++;assert.equal(canDecideWht070(cap,changed,checker,perms,"approve",verified),false,action+" binding");
 const forged=structuredClone(a);forged.details.bankReference="SENSITIVE_REFERENCE_TEST";assert.equal(canDecideWht070(cap,forged,checker,perms,"reject"),false,action+" raw reference");
 if(p.independentVerification){assert.equal(canDecideWht070(cap,a,checker,perms,"approve"),false,action+" verifier required");const bad=structuredClone(verified);bad.data.verification.verifiedByStaffId=checker;assert.equal(canDecideWht070(cap,a,checker,perms,"approve",bad),false,action+" verifier=checker");}
}
console.log("PASS — candidate WHT checker policy for four actions; missing permission, maker, stale binding, unredacted detail and verifier independence denied. No write is enabled.");
