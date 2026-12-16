/** Isolated strict 0.5.1 schema adapter. Not wired to production routes or grants. */
import { OPERATIONS_051, SCHEMAS_051 } from "./a45-contract-051-schema";
import { validSchema45 } from "./a45-stage0-validate";
type Operation = {method:string;path:string;responses:Record<string,unknown>;request:unknown};
const operations:Readonly<Record<string,Operation>>=OPERATIONS_051;
const schemas=SCHEMAS_051 as unknown as Parameters<typeof validSchema45>[3];
export function validResponseSchema051(operation:string,status:number,value:unknown):boolean{
 if(!Object.hasOwn(operations,operation))return false;
 const responses=operations[operation].responses;
 const schema=Object.hasOwn(responses,String(status))?responses[String(status)]:responses.default;
 return schema!==undefined&&validSchema45(schema,value,0,schemas);
}
export function validRequestSchema051(operation:string,value:unknown):boolean{
 if(!Object.hasOwn(operations,operation))return false;
 const schema=operations[operation].request;
 return schema!==null&&schema!==undefined&&validSchema45(schema,value,0,schemas);
}

export function operationId051(method:string,path:string):string|null{
 const entries=Object.entries(operations).filter(([,o])=>o.method===method&&o.path===path);
 return entries.length===1?entries[0][0]:null;
}
export function validCapabilitiesData051(value:unknown):boolean{ return validSchema45(SCHEMAS_051.Capabilities,value,0,schemas); }
export function validApprovalDetails051(value:unknown,action:string):boolean{
 return validSchema45(SCHEMAS_051.A4A5ApprovalDetails,value,0,schemas)&&typeof value==="object"&&value!==null&&!Array.isArray(value)&&(value as {action?:unknown}).action===action;
}

export function validMoneyFlowStatusData051(value:unknown):boolean{ return validSchema45(SCHEMAS_051.MoneyFlowVerificationStatus,value,0,schemas); }
