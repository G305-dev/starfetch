/** A7 staff-only GET operations from the contract matrix; no investor credentials. */
import {A67_CONTRACT_ROUTE_MATRIX} from "./operations-a67-contract";
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const A7_READ_OPERATIONS=A67_CONTRACT_ROUTE_MATRIX.filter(x=>x.method==="GET"&&(x.feature==="CAMPAIGNS"||x.feature==="NOTIFICATIONS")&&x.path.startsWith("/admin/"));
export type A7Read = typeof A7_READ_OPERATIONS[number];
export type A7Params=Record<string,string>;
export function getA7Read(id:string):A7Read|undefined{return A7_READ_OPERATIONS.find(x=>`a7.${x.operationId}`===id)}
export function a7ReadPath(op:A7Read,params:A7Params):string|null{
 let path:string=op.path.slice("/admin".length);const keys=[...path.matchAll(/\{(\w+)\}/g)].map(x=>x[1]);
 if(Object.keys(params).some(k=>!keys.includes(k)))return null;
 for(const k of keys){const v=params[k];if(!v||!UUID.test(v))return null;path=path.replace(`{${k}}`,v.toLowerCase())}return path;
}
export function matchA7Read(method:string,segments:readonly string[]):{operation:A7Read;params:A7Params}|null{
 if(method!=="GET")return null;
 for(const operation of A7_READ_OPERATIONS){const parts=operation.path.slice("/admin/".length).split("/");if(parts.length!==segments.length)continue;const params:A7Params={};
  if(parts.every((p,i)=>{if(!p.startsWith("{"))return p===segments[i];const v=segments[i];if(!UUID.test(v))return false;params[p.slice(1,-1)]=v.toLowerCase();return true}))return {operation,params};
 }
 return null;
}
