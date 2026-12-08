import { readFileSync } from "node:fs";
// Compile the validator standalone so this is a real execution, not a grep.
import { execSync } from "node:child_process";
execSync("npx --yes esbuild lib/admin-api/a2-validate.ts --format=esm --bundle --loader:.ts=ts --outfile=/tmp/a2v.mjs --log-level=error");
const v = await import("/tmp/a2v.mjs");

const ok = { governance:'ENABLED', emergencyRecovery:'ENABLED', permissions:[],
  actions:{ STAFF_INVITE:{request:true,decide:true} }, independentRecoveryAuthorization:{allowed:true,reason:null} };

const results=[];
const t=(name,cond)=>results.push([cond?"PASS":"FAIL",name]);

t("valid capabilities accepted", v.validateCapabilities(ok).ok===true);

// the old shape must now be REJECTED, not silently accepted
const oldShape={ governance:{state:'ENABLED'}, emergencyRecovery:{state:'ENABLED'}, permissions:[] };
t("legacy {state:...} shape rejected", v.validateCapabilities(oldShape).ok===false);

// fail closed: null capabilities deny
t("null capabilities deny STAFF_INVITE", v.mayRequest(null,"STAFF_INVITE").allowed===false);
// governance unavailable denies
t("governance UNAVAILABLE denies", v.mayRequest({...ok,governance:"UNAVAILABLE"},"STAFF_INVITE").allowed===false);
// absent action key denies
t("absent action key denies", v.mayRequest(ok,"STAFF_SUSPEND").allowed===false);
// request:false denies
t("request:false denies", v.mayRequest({...ok,actions:{STAFF_INVITE:{request:false,decide:true}}},"STAFF_INVITE").allowed===false);
// string "true" must NOT be truthy-accepted
t('string "true" is not a capability', v.validateCapabilities({...ok,actions:{STAFF_INVITE:{request:"true"}}}).value.actions.STAFF_INVITE.request===false);
// allowed action passes
t("request:true allows", v.mayRequest(ok,"STAFF_INVITE").allowed===true);

// independent recovery: needs allowed:true AND action AVAILABLE
t("independent denied when allowed:false", v.mayAuthorizeIndependently({...ok,independentRecoveryAuthorization:{allowed:false,reason:"NOT_SUPER_ADMIN"}},{state:"AVAILABLE"}).allowed===false);
t("independent denied when action not AVAILABLE", v.mayAuthorizeIndependently(ok,{state:"DENIED",reason:"OWN_ACCOUNT"}).allowed===false);
t("independent allowed when both hold", v.mayAuthorizeIndependently(ok,{state:"AVAILABLE"}).allowed===true);

// the recovery SUCCESS shape
// Round 3 tightened this: the authorizer's staffId and kind are now REQUIRED, and so
// is decidedAt. A display name alone is a label, not an identity.
const good={id:"11111111-1111-4111-8111-111111111111",action:"STAFF_RECOVERY_COMPLETE",status:"APPROVED",decisionMode:"INDEPENDENT_AUTHORIZATION",authorization:"INDEPENDENT",checker:null,authorizer:{displayName:"Ada",staffId:"22222222-2222-4222-8222-222222222222",kind:"STAFF"},target:{type:"STAFF",id:"22222222-2222-4222-8222-222222222222"},decidedAt:"2026-11-17T10:00:00.000Z",executedAt:"2026-11-17T10:00:00.000Z"};
t("correct recovery result accepted", v.validateIndependentRecoveryResult(good).ok===true);
t("recovery without authorizer staffId refused", v.validateIndependentRecoveryResult({...good,authorizer:{displayName:"Ada",kind:"STAFF"}}).ok===false);
t("recovery with a CHECKER authorizer refused", v.validateIndependentRecoveryResult({...good,authorizer:{...good.authorizer,kind:"CHECKER"}}).ok===false);
t("recovery without decidedAt refused", v.validateIndependentRecoveryResult({...good,decidedAt:undefined}).ok===false);
t("wrong action key rejected", v.validateIndependentRecoveryResult({...good,action:"STAFF_RECOVERY_REVIEW"}).ok===false);
t("checker object rejected", v.validateIndependentRecoveryResult({...good,checker:{displayName:"X"}}).ok===false);
t("missing checker key rejected", (()=>{const c={...good};delete c.checker;return v.validateIndependentRecoveryResult(c).ok===false})());
t("non-APPROVED rejected", v.validateIndependentRecoveryResult({...good,status:"PENDING"}).ok===false);
t("wrong decisionMode rejected", v.validateIndependentRecoveryResult({...good,decisionMode:"MAKER_CHECKER"}).ok===false);

// ── ROUND 4: the authorizer kind correction ──────────────────────────────────
// The contract's only authorizer kind is STAFF. Round 3 pinned INDEPENDENT_AUTHORIZER,
// which the backend never sends, so every genuine success was refused.
t("Round4: STAFF authorizer accepted (the contract's only kind)",
  v.validateIndependentRecoveryResult({...good,authorizer:{...good.authorizer,kind:"STAFF"}}).ok===true);
t("Round4: INDEPENDENT_AUTHORIZER rejected, not accepted as an alias",
  v.validateIndependentRecoveryResult({...good,authorizer:{...good.authorizer,kind:"INDEPENDENT_AUTHORIZER"}}).ok===false);
t("Round4: executedAt required (independent authorization executes immediately)",
  v.validateIndependentRecoveryResult({...good,executedAt:undefined}).ok===false);
t("Round4: response bound to the intended account",
  v.validateIndependentRecoveryResult({...good,target:{type:"STAFF",id:"33333333-3333-4333-8333-333333333333"}},{staffId:"22222222-2222-4222-8222-222222222222"}).ok===false);
t("Round4: same account accepted when bound",
  v.validateIndependentRecoveryResult(good,{staffId:"22222222-2222-4222-8222-222222222222"}).ok===true);
t("Round4: APPROVED+PENDING contradiction cannot both hold",
  v.validateIndependentRecoveryResult({...good,status:"PENDING",decisionMode:"INDEPENDENT_AUTHORIZATION"}).ok===false);

// staff record: missing etag must block action
const rec={id:"11111111-1111-4111-8111-111111111111",displayName:"X",status:"ACTIVE",version:3,etag:'"3"',mfa:{enrolled:true},recovery:{restricted:false},availableActions:{}};
t("valid record accepted", v.validateStaffRecord(rec).ok===true);
t("record without etag rejected", v.validateStaffRecord({...rec,etag:undefined}).ok===false);
t("record with float version rejected", v.validateStaffRecord({...rec,version:3.5}).ok===false);
t("record with unknown action state rejected", v.validateStaffRecord({...rec,availableActions:{X:{state:"MAYBE"}}}).ok===false);

for(const [r,n] of results) console.log(r.padEnd(5), n);
const fails=results.filter(([r])=>r==="FAIL").length;
console.log(`\n${results.length-fails}/${results.length} passed`);
process.exit(fails?1:0);
