/** Defensive semantic checks after the operation/status schema check. No inferred actions. */
import {validOperationalResponse} from "./operational-contract-validate";
import {A67_DELIVERY_LABELS} from "./a67-delivery-labels";
const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const amountFields=["postedCashMinor","reservedMinor","availableMinor","postedPrincipalMinor"] as const;
export function validA67Response(operation:string,status:number,value:unknown):boolean {
 if(!validOperationalResponse("a67",operation,status,value))return false;
 if(status>=300)return true;
 if(!row(value)||!row(value.data))return false;
 const data=value.data;
 if(operation==="getAccountBalances"){
  if(!Array.isArray(data.balances))return false;
  for(const balance of data.balances){
   if(!row(balance))return false;
   if(balance.status==="INCONSISTENT"&&amountFields.some(k=>balance[k]!==null))return false;
   if(balance.status==="NO_ACTIVITY"&&amountFields.some(k=>balance[k]!=="0"))return false;
   if(balance.status==="CONSISTENT"&&amountFields.some(k=>typeof balance[k]!=="string"))return false;
  }
 }
 if(operation==="getTrialBalance"&&(data.basis!=="POSTED_JOURNALS_ONLY"||data.externalOpeningBalances!=="NOT_RECORDED"||data.fxApplied!==false))return false;
 if(operation==="listObligations"&&data.gracePolicy!==null)return false;
 if(operation==="getNotificationChannels"){
  if(!row(data.features)||data.features.marketingDelivery!=="BLOCKED"||data.features.marketingBlocker!=="D-37_CONSENT_STANDARD_UNRESOLVED"||!Array.isArray(data.channels))return false;
  for(const channel of data.channels){
   if(!row(channel))return false;
   if((channel.channel==="SMS"||channel.channel==="PUSH")&&channel.status!=="UNSUPPORTED")return false;
   if(channel.channel==="EMAIL"&&channel.strongestState!=="ACCEPTED")return false;
  }
 }
 const entries=Array.isArray(data.items)?data.items:[data];
 for(const item of entries){
  if(!row(item))return false;
  if(item.kind==="CAMPAIGN"&&row(item.availableActions)&&row(item.availableActions.publish)&&item.availableActions.publish.state==="AVAILABLE")return false;
  if(typeof item.status==="string"&&typeof item.statusLabel==="string"){
   if(!Object.hasOwn(A67_DELIVERY_LABELS,item.status)||item.statusLabel!==A67_DELIVERY_LABELS[item.status])return false;
   if(item.status==="UNCERTAIN"&&item.nextAttemptAt!==null)return false;
  }
 }
 return true;
}
