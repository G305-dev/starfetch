/** Closed A7 template draft route registry; no approval, publication or delivery. */
import {A67_CONTRACT_ROUTE_MATRIX} from "./operations-a67-contract";
const ids=["createNotificationTemplate","createNotificationTemplateVersion","requestTemplateApproval"] as const;
export type A7TemplateWriteId=typeof ids[number];
export function getA7TemplateWrite(id:string){return A67_CONTRACT_ROUTE_MATRIX.find(x=>ids.some(k=>id===`a7.${k}`)&&id===`a7.${x.operationId}`)}
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function a7TemplateWritePath(id:string,params:Record<string,string|undefined>){const op=getA7TemplateWrite(id);if(!op)return null;let path:string=op.path.slice("/admin".length);const keys=[...path.matchAll(/\{(\w+)\}/g)].map(x=>x[1]);if(Object.keys(params).some(k=>!keys.includes(k)))return null;for(const key of keys){const value=params[key];if(!value||!UUID.test(value))return null;path=path.replace(`{${key}}`,value.toLowerCase())}return path}
export function matchA7TemplateWrite(method:string,segments:readonly string[]){if(method!=="POST")return null;for(const operation of A67_CONTRACT_ROUTE_MATRIX.filter(x=>ids.some(k=>x.operationId===k))){const parts=operation.path.slice("/admin/".length).split("/");if(parts.length!==segments.length)continue;const params:Record<string,string>={};if(parts.every((part,i)=>{if(!part.startsWith("{"))return part===segments[i];if(!UUID.test(segments[i]))return false;params[part.slice(1,-1)]=segments[i].toLowerCase();return true}))return {operation,params}}return null}
