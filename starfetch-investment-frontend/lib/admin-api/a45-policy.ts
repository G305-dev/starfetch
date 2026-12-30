import {matchesDecisionActor,isMakerDecisionMode} from "./approval-authorization";
import {canDecideWht070} from "./wht-change-policy-070";
import {WHT_ACTIONS,isWhtAction} from "./wht-070-contract";
import { THREE_PERSON, hasIndependentVerification051 } from "./money-flow-051-policy";
import type { GovernanceCapabilities, ApprovalView } from "./a2-contracts";
import type { A45Resource, AdjustmentScope, StepUpBinding, InvestmentDetail } from "./a45-contracts";
import { A45_CHANGE_PERMISSIONS, A45_UUID } from "./operations-a45";
import { isA45StepUpAction, verifyA45Binding, A45_STEP_UP_OPERATIONS } from "./step-up-registry";
import { validCapabilitiesData051 } from "./a45-contract-051-validate";
import { PRODUCT_CHANGE_ACTIONS_LABELS, INVESTMENT_CHANGE_ACTIONS_LABELS, MATURITY_CHANGE_ACTIONS_LABELS, TRANSACTION_CHANGE_ACTIONS_LABELS, RECONCILIATION_CHANGE_ACTIONS_LABELS } from "./a45-enums";

/** Existing synthetic-only restriction remains in place until authorisation. */
export function proposalUI(){
 return process.env.NODE_ENV==="development"&&typeof window!=="undefined"&&window.location.hostname==="admin.a45.test";
}
export const creation={
 PRODUCT_CREATE:["productCreate","Create product draft","products.draft"],
 EDIT_DRAFT:["productDraftUpdate","Edit product draft","products.draft"],
 INVESTMENT_PREPARE:["investmentPrepare","Prepare investment","investments.prepare"],
 TRANSACTION_PREPARE:["transactionPrepare","Prepare transaction","transactions.prepare"],
 FINANCE_STATEMENT_IMPORT:["financeStatementImport","Import statement","finance.statement-import"],
 LEDGER_ADJUSTMENT:["financeAdjustmentRequest","Request adjustment","finance.adjustment.request"],
} as const;
export type CreateAction=keyof typeof creation;
export type Scope=GovernanceCapabilities&{
 viewer?:{staffId:string};
 availableActions?:A45Resource["availableActions"];
 stepUp?:Record<string,StepUpBinding>;
};
export const labels:Record<string,string>={
 ...PRODUCT_CHANGE_ACTIONS_LABELS,...INVESTMENT_CHANGE_ACTIONS_LABELS,...MATURITY_CHANGE_ACTIONS_LABELS,...TRANSACTION_CHANGE_ACTIONS_LABELS,...RECONCILIATION_CHANGE_ACTIONS_LABELS,
 WHT_REMITTANCE_AUTHORIZE:"Authorize WHT batch",WHT_REMITTANCE_SETTLE:"Settle WHT batch",WHT_REMITTANCE_CANCEL:"Cancel WHT batch",WHT_REMITTANCE_CORRECTION:"Correct WHT batch",
 ...Object.fromEntries(Object.entries(creation).map(([k,v])=>[k,v[1]]))
};
export const approvalNames=[...A45_CHANGE_PERMISSIONS.map(x=>x.action),"LEDGER_ADJUSTMENT",...Object.keys(WHT_ACTIONS)];
export const isFinancialApproval=(v:string)=>approvalNames.includes(v);
function expected(action:string){
 const policy=A45_CHANGE_PERMISSIONS.find(p=>p.action===action);
 if(policy)return policy;
 if(!Object.hasOwn(creation,action))return null;
 return {maker:creation[action as CreateAction][2],checker:action==="LEDGER_ADJUSTMENT"?"finance.approve":undefined};
}
function authorizedCore(action:string,scope:Scope|undefined,actor:string,record:A45Resource|AdjustmentScope|undefined,id:string,version:number){
 const p=expected(action),c=scope?.actions?.[action],a=(record as A45Resource|undefined ??scope)?.availableActions?.[action];
 if(!p||!A45_UUID.test(actor)||scope?.viewer?.staffId!==actor||scope.governance!=="ENABLED"||c?.feature!=="ENABLED"||c.request!==true||
 !Array.isArray(scope.permissions)||!scope.permissions.includes(p.maker)||c.makerPermission!==p.maker||c.checkerPermission!==p.checker||
 a?.state!=="AVAILABLE"||a.requiredPermission!==p.maker||a.checkerPermission!==p.checker||!Array.isArray(a.blockers)||a.blockers.length||a.approvalRequestId!==undefined)return false;
 if(record&&(record.version!==version||record.etag!=='"'+version+'"'))return false;
 if(action==="LEDGER_ADJUSTMENT"&&(!record||!("currency" in record)||record.currency!==id||id!=="NGN"))return false;
 const b=(record as A45Resource|undefined ??scope)?.stepUp?.[action];
 return isA45StepUpAction(action)?verifyA45Binding(action,b,id,version):!b;
}
/** Draft PATCH is a direct record operation, not an A2 maker/checker action.
 * The backend's record-specific availability and both viewer permission sources
 * must agree; the 0.4.0 capabilities action map has no direct-edit entry. */
export function authorizedProductDraftEdit040(scope:Scope|undefined,actor:string,permissions:readonly string[],record:(A45Resource & {productId?:string;status?:string})|undefined,id:string,version:number){
 if(!scope||!record||!validCapabilitiesData051(scope)||!A45_UUID.test(actor)||!A45_UUID.test(id)||scope.viewer?.staffId!==actor||record.productId!==id||record.status!=="DRAFT"||!Number.isSafeInteger(version)||version<1||record.version!==version||record.etag!=='"'+version+'"'||scope.governance!=="ENABLED")return false;
 if(!Array.isArray(scope.permissions)||!scope.permissions.includes("products.draft")||!permissions.includes("products.draft"))return false;
 const features=scope.features;
 if(!features||typeof features!=="object"||Array.isArray(features))return false;
 for(const name of ["GOVERNANCE","INVESTOR_ACCOUNTS","PRODUCTS_INVESTMENTS"]){
  const f=(features as Record<string,unknown>)[name];if(!f||typeof f!=="object"||Array.isArray(f)||(f as {state?:unknown}).state!=="ENABLED")return false;
 }
 const a=record.availableActions?.EDIT_DRAFT;
 return a?.state==="AVAILABLE"&&a.requiredPermission==="products.draft"&&a.checkerPermission===undefined&&Array.isArray(a.blockers)&&a.blockers.length===0&&a.approvalRequestId===undefined&&!record.stepUp?.EDIT_DRAFT;
}
/** Generic action forms may never send quote-bound requests. */
export function authorized(action:string,scope:Scope|undefined,actor:string,record:A45Resource|AdjustmentScope|undefined,id:string,version:number){
 if(action==="INVESTMENT_REDEMPTION"||action==="INVESTMENT_ROLLOVER")return false;
 // 0.4.0 requires the ledger for funding, booking, maturity and transaction actions even when another
 // upstream availability field is inconsistent. Never infer permission from it.
 if(["INVESTMENT_FUNDING_VERIFY","INVESTMENT_FUNDING_RELEASE","INVESTMENT_BOOK","MATURITY_SETTLEMENT","INTEREST_PAYMENT_SETTLEMENT","TRANSACTION_APPROVE","TRANSACTION_SETTLE","TRANSACTION_REVERSE"].includes(action)){
  if(!scope||!validCapabilitiesData051(scope)||!scope.features||typeof scope.features!=="object")return false;
  const ledger=(scope.features as Record<string,unknown>).FINANCIAL_LEDGER;
  if(!ledger||typeof ledger!=="object"||Array.isArray(ledger)||(ledger as {state?:unknown}).state!=="ENABLED")return false;
 }
 return authorizedCore(action,scope,actor,record,id,version);
}
/** A schedule period is authorized only by its own action and all required feature gates. */
export function authorizedInterestPeriod051(scope:Scope|undefined,actor:string,permissions:readonly string[],period:A45Resource|undefined,id:string,version:number){
 if(!proposalUI()||!scope||!period||!validCapabilitiesData051(scope)||!permissions.includes("maturities.settlement.request")||!authorized("INTEREST_PAYMENT_SETTLEMENT",scope,actor,period,id,version))return false;
 for(const name of ["GOVERNANCE","INVESTOR_ACCOUNTS","PRODUCTS_INVESTMENTS","FINANCIAL_LEDGER","INVESTMENT_LIFECYCLE"]){const f=(scope.features as Record<string,unknown>)?.[name];if(!f||typeof f!=="object"||Array.isArray(f)||(f as {state?:unknown}).state!=="ENABLED")return false;}
 return true;
}
/** Only the reviewed quote form may use this; the server-side development/loopback write gate remains unchanged. */
export function authorizedQuote040(action:string,scope:Scope|undefined,actor:string,permissions:readonly string[],record:InvestmentDetail|undefined,id:string,version:number,response:unknown){
 if(!proposalUI()||!(action==="INVESTMENT_REDEMPTION"||action==="INVESTMENT_ROLLOVER")||!scope||!record||!validCapabilitiesData051(scope)||!authorizedCore(action,scope,actor,record,id,version))return false;
 const policy=expected(action);if(!policy||!permissions.includes(policy.maker))return false;
 const features=scope.features;
 if(!features||typeof features!=="object"||Array.isArray(features))return false;
 for(const name of ["GOVERNANCE","INVESTOR_ACCOUNTS","PRODUCTS_INVESTMENTS","FINANCIAL_LEDGER","INVESTMENT_LIFECYCLE"]){
  const entry=(features as Record<string,unknown>)[name];if(!entry||typeof entry!=="object"||Array.isArray(entry)||(entry as {state?:unknown}).state!=="ENABLED")return false;
 }
 if(!response||typeof response!=="object"||Array.isArray(response))return false;
 const r=response as Record<string,unknown>,q=r.quote;
 if(r.policyMode!=="SYNTHETIC_TEST_ONLY"||r.canRequest!==true||!Array.isArray(r.blockers)||r.blockers.length!==0||r.requiredPermission!==policy.maker||r.checkerPermission!==policy.checker||!q||typeof q!=="object"||Array.isArray(q))return false;
 const quote=q as Record<string,unknown>;
 if(quote.investmentId!==id||quote.investmentVersion!==version||quote.currency!==record.currency||typeof quote.quoteHash!=="string"||!/^[0-9a-f]{64}$/.test(quote.quoteHash)||!record.maturity||quote.maturityId!==record.maturity.maturityId)return false;
 if(action==="INVESTMENT_REDEMPTION")return !!record.terms&&record.terms.status==="APPROVED"&&quote.productTermVersionId===record.productTermVersionId&&quote.productTermVersionId===record.terms.productTermVersionId&&quote.termContentHash===record.terms.contentHash&&quote.outstandingBeforeMinor===record.outstandingPrincipalMinor;
 const target=quote.target;
 return quote.sourcePrincipalMinor===record.outstandingPrincipalMinor&&Array.isArray(quote.rolloverOptions)&&quote.rolloverOptions.includes(quote.option)&&["PRINCIPAL_ONLY","PRINCIPAL_PLUS_NET_INTEREST","CUSTOM_PARTIAL_PRINCIPAL"].includes(String(quote.option))&&(quote.option!=="CUSTOM_PARTIAL_PRINCIPAL"||(typeof quote.rolloverPrincipalMinor==="string"&&/^[1-9][0-9]{0,14}$/.test(quote.rolloverPrincipalMinor)))&&!!target&&typeof target==="object"&&!Array.isArray(target)&&typeof (target as Record<string,unknown>).contentHash==="string"&&/^[0-9a-f]{64}$/.test(String((target as Record<string,unknown>).contentHash))&&typeof (target as Record<string,unknown>).productTermVersionId==="string"&&A45_UUID.test((target as Record<string,string>).productTermVersionId);
}
export function financialDecision(v:ApprovalView,scope:Scope|undefined,actor:string,kind:"approve"|"reject",verification?:unknown,permissions:readonly string[]=[]){
 if(isWhtAction(v.action))return !!scope&&canDecideWht070({data:scope,meta:{}},v,actor,permissions,kind,verification);
 const key=String(v.action),p=expected(key),cap=scope?.actions?.[key],b=v.viewer?.stepUp?.[kind];
 // In addition to the normal checker authorization, require the exact independent
 // verification for this approval, target version and request hash.
 if(kind==="approve" && THREE_PERSON.has(key) && !hasIndependentVerification051(verification,v,actor))return false;
 return !!(isFinancialApproval(key)&&isA45StepUpAction(key)&&p?.checker&&scope?.governance==="ENABLED"&&scope.viewer?.staffId===actor&&
 A45_UUID.test(actor)&&cap?.feature==="ENABLED"&&cap.decide===true&&cap.makerPermission===p.maker&&cap.checkerPermission===p.checker&&
 Array.isArray(scope.permissions)&&scope.permissions.includes(p.checker)&&v.requiredMakerPermission===p.maker&&v.requiredCheckerPermission===p.checker&&
 v.maker?.staffId&&A45_UUID.test(v.maker.staffId)&&matchesDecisionActor(v,actor)&&
 (v.viewer?.blockedReason==null||(kind==="reject"&&v.viewer?.blockedReason==="INDEPENDENT_ACTOR_REQUIRED"))&&
 v.status==="PENDING"&&isMakerDecisionMode(v)&&v.checker===null&&v.etag==='"'+v.version+'"'&&
 v.target?.type===A45_STEP_UP_OPERATIONS[key].targetType&&(key==="LEDGER_ADJUSTMENT"?v.target.id==="NGN":A45_UUID.test(v.target.id))&&
 v.viewer[kind==="approve"?"canApprove":"canReject"]===true&&b?.operation==="governance."+kind&&b.targetType==="admin_approval_request"&&b.targetId===v.id&&b.targetVersion===v.version);
}
/** A2 cancellation remains a direct maker operation, never a checker decision. */
export function financialCancel(v:ApprovalView,actor:string,permissions:readonly string[]=[]){
 return (!isWhtAction(v.action)||permissions.includes("approvals.read"))&&isFinancialApproval(String(v.action))&&A45_UUID.test(actor)&&v.maker?.staffId===actor&&
 v.status==="PENDING"&&isMakerDecisionMode(v)&&v.checker===null&&v.viewer?.canCancel===true&&
 v.etag==='"'+v.version+'"'&&Number.isSafeInteger(v.version)&&v.version>=1;
}
export function resourceLink(v:ApprovalView){
 const key=String(v.action);
 if(!isFinancialApproval(key)||!isA45StepUpAction(key)||!v.target||v.target.type!==A45_STEP_UP_OPERATIONS[key].targetType)return null;
 if(v.target.type==="ledger_currency")return v.target.id==="NGN"?"/admin/finance":null;
 if(!A45_UUID.test(v.target.id))return null;
 const paths:Record<string,string>={product:"products",investment:"investments",financial_transaction:"transactions",investment_maturity:"maturities",reconciliation_item:"finance/reconciliation"};
 return paths[v.target.type]?"/admin/"+paths[v.target.type]+"?record="+v.target.id:null;
}
