/** Closed A8/A9 GET inventory; alias is local to this BFF, never an upstream route. */
import {A89_READ_CONTRACT} from "./a89-reads-contract";
import {validSchema67} from "./a67-schema-validate";
export type A89ReadId=`a89.read.${string}`;
export type A89Read=(typeof A89_READ_CONTRACT)[number];
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const document=/^(?:ind|ver|corp)_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function getA89Read(id:string):A89Read|undefined{return A89_READ_CONTRACT.find(x=>`a89.read.${x.operationId}`===id)}
export function a89ReadPath(op:A89Read,params:Record<string,string|undefined>):string|null{
 let path:string=op.path;const names=[...path.matchAll(/\{(\w+)\}/g)].map(m=>m[1]);if(Object.keys(params).some(k=>!names.includes(k)))return null;
 for(const n of names){const v=params[n];if(!v||!(n==='documentId'?document:uuid).test(v))return null;path=path.replace(`{${n}}`,v.toLowerCase())}return '/'+path;
}
export function matchA89Read(method:string,segments:readonly string[]):{operation:A89Read;params:Record<string,string>}|null{
 if(method!=="GET"||segments[0]!=="a89")return null;const received=segments.slice(1);
 for(const operation of A89_READ_CONTRACT){const parts=operation.path.split('/');if(parts.length!==received.length)continue;const params:Record<string,string>={};
  if(parts.every((part,i)=>{if(!part.startsWith('{'))return part===received[i];const key=part.slice(1,-1),v=received[i];if(!(key==='documentId'?document:uuid).test(v))return false;params[key]=v.toLowerCase();return true}))return {operation,params};
 }return null;
}
type Param={name:string;required:boolean;schema:{type?:string;format?:string}};
export function a89ReadQuery(op:A89Read,input:URLSearchParams):string|null{
 const ps:readonly Param[]=op.query,allowed=new Set(ps.map(p=>p.name));for(const k of input.keys())if(!allowed.has(k)||input.getAll(k).length!==1)return null;
 const out=new URLSearchParams();for(const p of ps){const raw=input.get(p.name);if(raw===null){if(p.required)return null;continue}let value:unknown=raw;
  if(p.schema.type==='integer'){if(!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw)))return null;value=Number(raw)}
  if(!validSchema67(p.schema,value))return null;out.append(p.name,String(value));
 }
 if(input.has('from')&&input.has('to')&&Date.parse(input.get('from')!)>Date.parse(input.get('to')!))return null;
 return out.toString();
}
