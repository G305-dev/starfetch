/** The three read-only A6 admin operations. Investor routes are never in this table. */
export const A6_READ_OPERATIONS = [
 {id:"a6.getTrialBalance",contractId:"getTrialBalance",path:"/finance/trial-balance",gate:"A5"},
 {id:"a6.getAccountBalances",contractId:"getAccountBalances",path:"/finance/account-balances/{accountId}",gate:"A5"},
 {id:"a6.listObligations",contractId:"listObligations",path:"/obligations",gate:"A4"},
] as const;
export type A6ReadOperation = typeof A6_READ_OPERATIONS[number];
export type A6ReadOperationId = A6ReadOperation["id"];
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function getA6ReadOperation(id:string):A6ReadOperation|undefined{return A6_READ_OPERATIONS.find(op=>op.id===id)}
export function a6ReadPath(op:A6ReadOperation,params:{accountId?:string}):string|null{
 if(op.path.includes("{accountId}"))return typeof params.accountId==="string"&&UUID.test(params.accountId)?op.path.replace("{accountId}",params.accountId.toLowerCase()):null;
 return Object.keys(params).length===0?op.path:null;
}
export function matchA6ReadRoute(method:string,segments:readonly string[]):{operation:A6ReadOperation;params:{accountId?:string}}|null{
 if(method!=="GET")return null;
 for(const operation of A6_READ_OPERATIONS){
  const parts=operation.path.slice(1).split("/");if(parts.length!==segments.length)continue;
  const params:{accountId?:string}={};
  const matches=parts.every((p,i)=>{if(p!=="{accountId}")return p===segments[i];if(!UUID.test(segments[i]))return false;params.accountId=segments[i].toLowerCase();return true});
  if(matches)return {operation,params};
 }
 return null;
}
