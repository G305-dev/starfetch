/** WHT 0.7.0 exact action matrix. Policy availability remains backend authoritative. */
import {validOperationalRequest} from "./operational-contract-validate";
import {isBusinessDate} from "./a45-money";
export const WHT_ACTIONS = {
 WHT_REMITTANCE_AUTHORIZE:{maker:"finance.wht.prepare",checker:"finance.wht.approve",independentVerification:true},
 WHT_REMITTANCE_SETTLE:{maker:"finance.wht.prepare",checker:"transactions.settle.verify",independentVerification:false},
 WHT_REMITTANCE_CANCEL:{maker:"finance.wht.prepare",checker:"finance.wht.approve",independentVerification:false},
 WHT_REMITTANCE_CORRECTION:{maker:"finance.wht.prepare",checker:"finance.approve",independentVerification:true},
} as const;
export type WhtAction=keyof typeof WHT_ACTIONS;
export function isWhtAction(v:unknown):v is WhtAction{return typeof v==="string"&&Object.hasOwn(WHT_ACTIONS,v)}
const row=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==="object"&&!Array.isArray(x);
export function validWhtPrepare(value:unknown):boolean{
 if(!row(value)||!validOperationalRequest("a45","prepareWhtRemittanceBatch",value))return false;
 return typeof value.periodStart==="string"&&typeof value.periodEnd==="string"&&isBusinessDate(value.periodStart)&&isBusinessDate(value.periodEnd)&&value.periodStart<=value.periodEnd;
}
export function validWhtChange(value:unknown):boolean{
 if(!row(value)||!validOperationalRequest("a45","requestWhtRemittanceChange",value)||!isWhtAction(value.action)||typeof value.reason!=="string"||value.reason.trim()!==value.reason||Array.from(value.reason.trim()).length<8)return false;
 if(value.action==="WHT_REMITTANCE_SETTLE"&&value.outcome==="POSTED")return row(value.evidence)&&typeof value.evidence.valueDate==="string"&&isBusinessDate(value.evidence.valueDate);
 return true;
}
