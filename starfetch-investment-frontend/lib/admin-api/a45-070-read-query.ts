/** Strict allowlisted query building for the new operational reads. */
import {A45_070_READ_QUERY_CONTRACT} from "./a45-070-read-query-contract";
import {validSchema45} from "./a45-stage0-validate";
import {isBusinessDate} from "./a45-money";
type Parameter={name:string;required:boolean;schema:{type?:string;pattern?:string}};
const table:Readonly<Record<string,readonly Parameter[]>>=A45_070_READ_QUERY_CONTRACT;
export function buildA45OpsReadQuery(operation:string,input:URLSearchParams):{ok:true;query:string}|{ok:false;reason:string}{
 if(!Object.hasOwn(table,operation))return {ok:false,reason:"Unknown operation"};
 const params=table[operation],allowed=new Set(params.map(x=>x.name));
 for(const key of input.keys())if(!allowed.has(key)||input.getAll(key).length!==1)return {ok:false,reason:"Unknown or repeated filter"};
 const out=new URLSearchParams();
 for(const p of params){const raw=input.get(p.name);if(raw===null){if(p.required)return {ok:false,reason:`${p.name} is required`};continue}let value:unknown=raw;
  if(p.schema.type==="integer"){if(!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw)))return {ok:false,reason:`Invalid ${p.name}`};value=Number(raw)}
  if(!validSchema45(p.schema,value)||(p.schema.pattern==="^\\d{4}-\\d{2}-\\d{2}$"&&!isBusinessDate(raw)))return {ok:false,reason:`Invalid ${p.name}`};
  out.append(p.name,typeof value==="number"?String(value):raw);
 }
 if(operation==="getWhtSchedule"&&(input.get("currency")!=="NGN"||input.get("periodStart")!>input.get("periodEnd")!))return {ok:false,reason:"Invalid currency or period"};
 return {ok:true,query:out.toString()};
}
