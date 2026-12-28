/** Schema adapters for the supplied operational contracts. Not a route registration. */
import {validSchema45} from "./a45-stage0-validate";
import {validSchema67} from "./a67-schema-validate";
import {A45_070_SCHEMAS,A45_070_OPERATIONS} from "./a45-contract-070-schema";
import {A67_060_SCHEMAS,A67_060_OPERATIONS} from "./a67-contract-060-schema";
type Operation = {method:string;path:string;responses:Record<string,unknown>;request:unknown};
type Registry = NonNullable<Parameters<typeof validSchema45>[3]>;
const contracts = {
 a45: {schemas:A45_070_SCHEMAS as unknown as Registry, operations:A45_070_OPERATIONS as unknown as Record<string,Operation>},
 a67: {schemas:A67_060_SCHEMAS as unknown as Registry, operations:A67_060_OPERATIONS as unknown as Record<string,Operation>},
};
export function validOperationalResponse(contract:keyof typeof contracts,operation:string,status:number,value:unknown):boolean {
 const {schemas,operations}=contracts[contract];
 if(!Object.hasOwn(operations,operation))return false;
 const responses=operations[operation].responses;
 const schema=Object.hasOwn(responses,String(status))?responses[String(status)]:responses.default;
 return schema!==undefined&&(contract === "a67" ? validSchema67(schema,value,0,schemas) : validSchema45(schema,value,0,schemas));
}
export function validOperationalRequest(contract:keyof typeof contracts,operation:string,value:unknown):boolean {
 const {schemas,operations}=contracts[contract];
 if(!Object.hasOwn(operations,operation))return false;
 const schema=operations[operation].request;
 return schema!==null&&schema!==undefined&&(contract === "a67" ? validSchema67(schema,value,0,schemas) : validSchema45(schema,value,0,schemas));
}

/** Validate the contract's redacted financial approval summary, never raw evidence. */
export function validWhtApprovalDetails070(value:unknown,action:string):boolean {
 const schemas=A45_070_SCHEMAS as unknown as Registry;
 return typeof value==="object"&&value!==null&&!Array.isArray(value)&&(value as {action?:unknown}).action===action&&validSchema45(A45_070_SCHEMAS.A4A5ApprovalDetails,value,0,schemas);
}
