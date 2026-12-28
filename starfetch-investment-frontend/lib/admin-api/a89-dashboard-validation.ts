import {validSchema67} from "./a67-schema-validate";
import {A89_DASHBOARD_SCHEMAS} from "./a89-dashboard-schema";
const schemas=A89_DASHBOARD_SCHEMAS as unknown as NonNullable<Parameters<typeof validSchema67>[3]>;
const envelope={type:"object",additionalProperties:false,required:["data","meta"],properties:{data:{$ref:"#/components/schemas/DashboardSummary"},meta:{$ref:"#/components/schemas/Meta"}}};
const keys=["pendingApprovals","activeStaff","securityEvents24h","investmentAccountsActive","openSupportTickets","downloadRequestsPending","exportJobsQueued","financialPositions"] as const;
export type DashboardTile89={key:typeof keys[number];status:"AVAILABLE"|"UNAVAILABLE"|"UNKNOWN";value:string|null;unit:"COUNT";currency:null;asOf:string|null;reason:string|null};
export type DashboardSummary89={generatedAt:string;tiles:DashboardTile89[]};
export function validDashboard89(v:unknown):v is {data:DashboardSummary89;meta:Record<string,unknown>} {
 if(!validSchema67(envelope,v,0,schemas))return false;
 const {tiles}=(v as {data:DashboardSummary89}).data;
 if(new Set(tiles.map(t=>t.key)).size!==keys.length||keys.some(k=>!tiles.some(t=>t.key===k)))return false;
 return tiles.every(t=>{
  if(t.key==="financialPositions"&&(t.status!=="UNAVAILABLE"||t.reason!=="NOT_RELEASED"||t.value!==null))return false;
  if(t.status==="AVAILABLE")return typeof t.value==="string"&&t.reason===null;
  if(t.value!==null)return false;
  return t.status==="UNAVAILABLE"?["FEATURE_OFF","PERMISSION_REQUIRED","NOT_RELEASED"].includes(t.reason??""):["QUERY_TIMEOUT","SOURCE_ERROR"].includes(t.reason??"");
 });
}
