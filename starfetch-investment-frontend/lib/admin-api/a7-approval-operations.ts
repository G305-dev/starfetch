/** Explicit A7 maker routes only; excludes checker decisions and publication. */
import {A67_CONTRACT_ROUTE_MATRIX} from "./operations-a67-contract";
import {A7_APPROVAL_POLICIES,type A7ApprovalAction} from "./a7-approval-policy";
const supported:A7ApprovalAction[]=["NOTIFICATION_SEND","NOTIFICATION_RETRY","NOTIFICATION_SETTINGS_CHANGE","CAMPAIGN_APPROVE"];
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function getA7ApprovalOperation(id:string){const action=supported.find(k=>id===`a7approval.${A7_APPROVAL_POLICIES[k].operation}`);if(!action)return null;const operation=A67_CONTRACT_ROUTE_MATRIX.find(o=>o.operationId===A7_APPROVAL_POLICIES[action].operation);return operation?{action,operation}:null}
export function a7ApprovalPath(id:string,params:Record<string,string|undefined>){const m=getA7ApprovalOperation(id);if(!m)return null;let p:string=m.operation.path.slice("/admin".length);const keys=[...p.matchAll(/\{(\w+)\}/g)].map(x=>x[1]);if(Object.keys(params).some(k=>!keys.includes(k)))return null;for(const k of keys){const v=params[k];if(!v||!uuid.test(v))return null;p=p.replace(`{${k}}`,v.toLowerCase())}return p}
export function matchA7ApprovalOperation(method:string,segments:readonly string[]){if(method!=="POST")return null;for(const action of supported){const m=getA7ApprovalOperation(`a7approval.${A7_APPROVAL_POLICIES[action].operation}`);if(!m)continue;const parts=m.operation.path.slice("/admin/".length).split("/"),params:Record<string,string>={};if(parts.length===segments.length&&parts.every((p,i)=>{if(!p.startsWith("{"))return p===segments[i];if(!uuid.test(segments[i]))return false;params[p.slice(1,-1)]=segments[i].toLowerCase();return true}))return {...m,params}}
 return null;
}
