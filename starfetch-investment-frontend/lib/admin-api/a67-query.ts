/** Closed, deterministic query validation; this does not register a route. */
import {A67_QUERY_CONTRACT} from "./a67-query-contract";
import {validSchema67} from "./a67-schema-validate";
import {isBusinessDate} from "./a45-money";
type Parameter = {name:string; required:boolean; schema:{type?:string;pattern?:string}};
const table:Readonly<Record<string,readonly Parameter[]>>=A67_QUERY_CONTRACT;
export type A67QueryResult = {ok:true;query:string}|{ok:false;reason:string};
export function buildA67Query(operation:string, input:URLSearchParams, todayUtc = new Date().toISOString().slice(0,10)):A67QueryResult {
 if(!Object.hasOwn(table,operation))return {ok:false,reason:"unknown operation"};
 const params=table[operation],allowed=new Set(params.map(p=>p.name));
 for(const key of input.keys())if(!allowed.has(key)||input.getAll(key).length!==1)return {ok:false,reason:"unknown or repeated parameter"};
 const out=new URLSearchParams();
 for(const p of params){
  const raw=input.get(p.name);
  if(raw===null){if(p.required)return {ok:false,reason:`${p.name} is required`};continue}
  let value:unknown=raw;
  if(p.schema.type==="integer"){
   if(!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))return {ok:false,reason:`invalid ${p.name}`};
   value=Number(raw);
  }
  if(!validSchema67(p.schema,value))return {ok:false,reason:`invalid ${p.name}`};
  if(p.schema.pattern==="^\\d{4}-\\d{2}-\\d{2}$"&&!isBusinessDate(raw))return {ok:false,reason:`invalid ${p.name}`};
  out.append(p.name,typeof value==="number"?String(value):raw);
 }
 if(operation==="getTrialBalance"){
  const asOf=input.get("asOf"),from=input.get("dateFrom"),to=input.get("dateTo");
  if((asOf&&(from||to))||Boolean(from)!==Boolean(to))return {ok:false,reason:"invalid date mode"};
  if(!isBusinessDate(todayUtc))return {ok:false,reason:"invalid current date"};
  if([asOf,from,to].some(date=>date!==null&&date>todayUtc))return {ok:false,reason:"future date"};
  if(from&&to){
   const span=(Date.parse(to+"T00:00:00Z")-Date.parse(from+"T00:00:00Z"))/86400000;
   if(span<0||span>731)return {ok:false,reason:"invalid date range"};
  }
 }
 return {ok:true,query:out.toString()};
}
