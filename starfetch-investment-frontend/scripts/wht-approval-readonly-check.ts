/** Synthetic only: WHT approval classification and redacted 0.7 detail validation. */
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {validateApproval} from "../lib/admin-api/a2-validate";
import {financialDecision,financialCancel,isFinancialApproval,labels,approvalNames} from "../lib/admin-api/a45-policy";
import {buildA2Query} from "../lib/admin-api/a2-query";
import {WHT_ACTIONS} from "../lib/admin-api/wht-070-contract";
const data=JSON.parse(readFileSync("tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json","utf8")).fixtures;
const names={WHT_REMITTANCE_AUTHORIZE:"requestWhtRemittanceChange.202.authorize",WHT_REMITTANCE_SETTLE:"requestWhtRemittanceChange.202.settle",WHT_REMITTANCE_CORRECTION:"requestWhtRemittanceChange.202.correction",WHT_REMITTANCE_CANCEL:"requestWhtRemittanceChange.202.authorize"};
const actor="00000000-0000-4000-8000-000000000901";
for(const [action,name] of Object.entries(names)){
 const view=structuredClone(data[name].body.response.data);if(action==="WHT_REMITTANCE_CANCEL"){view.action=action;view.details.action=action;view.details.toStatus="CANCELLED";view.details.reasonCode="SCHEDULE_ERROR"}
 assert.equal(validateApproval(view).ok,true,action);assert.equal(isFinancialApproval(action),true);assert.ok(approvalNames.includes(action));assert.ok(labels[action]);assert.equal(buildA2Query("approvals",{action}).ok,true);
 // Until signed, synthetic-only decision/verification paths are complete, UI decision and cancellation remain shut.
 assert.equal(financialDecision(view,undefined,actor,"approve"),false);assert.equal(financialDecision(view,undefined,actor,"reject"),false);assert.equal(financialCancel(view,actor),false);
 for(const bad of [{...view.details,bankReference:"SENSITIVE_REFERENCE_TEST"},{...view.details,requestPayloadHash:"a".repeat(64)},{...view.details,action:"WHT_REMITTANCE_INVALID"}]){const forged={...view,details:bad};assert.equal(validateApproval(forged).ok,false,`${action}: deny unredacted or wrong-action details`)}
}
assert.equal(Object.keys(WHT_ACTIONS).length,4);
console.log("PASS — all four WHT approval details classified and validated; unredacted references and digests rejected; decisions and cancellation remain disabled.");
