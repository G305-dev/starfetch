/** Read-only additions in A4/A5 0.7.0; writes remain in their own gated workflow. */
export const A45_070_READ_OPERATIONS = [
 {id:"a45ops.getReleasePolicy",contractId:"getReleasePolicy",path:"/finance/release-policy"},
 {id:"a45ops.getWhtSchedule",contractId:"getWhtSchedule",path:"/finance/wht/schedule"},
 {id:"a45ops.listWhtRemittanceBatches",contractId:"listWhtRemittanceBatches",path:"/finance/wht/remittance-batches"},
 {id:"a45ops.getWhtRemittanceBatch",contractId:"getWhtRemittanceBatch",path:"/finance/wht/remittance-batches/{batchId}"},
 {id:"a45ops.getOpeningState",contractId:"getOpeningState",path:"/finance/opening-state"},
 {id:"a45ops.getAccountBalanceContract",contractId:"getAccountBalanceContract",path:"/finance/balance-contract/{accountId}"},
] as const;
export type A45OpsRead=typeof A45_070_READ_OPERATIONS[number];
type Params={accountId?:string;batchId?:string};
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function getA45OpsRead(id:string):A45OpsRead|undefined{return A45_070_READ_OPERATIONS.find(x=>x.id===id)}
export function a45OpsReadPath(op:A45OpsRead,params:Params):string|null{
 const names=[...op.path.matchAll(/\{(accountId|batchId)\}/g)].map(x=>x[1] as keyof Params);
 if(Object.keys(params).some(k=>!names.includes(k as keyof Params)))return null;
 let path:string=op.path;for(const name of names){const value=params[name];if(!value||!UUID.test(value))return null;path=path.replace(`{${name}}`,value.toLowerCase())}return path;
}
export function matchA45OpsRead(method:string,segments:readonly string[]):{operation:A45OpsRead;params:Params}|null{
 if(method!=="GET")return null;
 for(const operation of A45_070_READ_OPERATIONS){const parts=operation.path.slice(1).split("/");if(parts.length!==segments.length)continue;const params:Params={};
  if(parts.every((part,i)=>{if(part!=="{accountId}"&&part!=="{batchId}")return part===segments[i];if(!UUID.test(segments[i]))return false;params[part==="{accountId}"?"accountId":"batchId"]=segments[i].toLowerCase();return true}))return {operation,params};
 }
 return null;
}
