/** Independent 0.4.0 conformance, official unmodified OpenAPI and fixtures. */
import {readFileSync} from "node:fs";
import {A45_OPERATIONS,A45_CHANGE_PERMISSIONS,A45_CONTRACT_VERSION} from "../lib/admin-api/operations-a45";
import {matchA4Route,matchA5Route} from "../lib/admin-api/a45-routes";
import {validateA45Body} from "../lib/admin-api/a45-body";
import {validA45Response} from "../lib/admin-api/a45-response";
import {validResponseSchema040,operationId040} from "../lib/admin-api/a45-contract-040-validate";
import {buildA45Query} from "../lib/admin-api/a45-query";
import {classifyA2Error} from "../lib/admin-api/a2-errors";
import {A45_STEP_UP_OPERATIONS,verifyA45Binding} from "../lib/admin-api/step-up-registry";
import {blockerLabel} from "../lib/admin-api/a45-enums";
import {serializeA45Body} from "../lib/admin-api/a45-client";
import {strict as assert} from "node:assert";
const folder="tests/a45/contract-040/";
const read=(name:string)=>JSON.parse(readFileSync(folder+name,"utf8"));
const spec=read("ADMIN_A4_A5_OPENAPI_0.4.0.json");
const fixtures=read("ADMIN_A4_A5_RESPONSE_FIXTURES_0.4.0.json").fixtures;
assert.equal(spec.info.version,"0.4.0-a4a5");
assert.equal(A45_CONTRACT_VERSION,spec.info.version);
const ref=(v:any)=>v.$ref?spec.components.parameters[v.$ref.split("/").pop()]:v;
const id="00000000-0000-4000-8000-000000000001";
let operations=0,mutations=0,success=0,errors=0,negativeFixtureChecks=0;
const failures:string[]=[];
for(const [path,group] of Object.entries<any>(spec.paths)) for(const [method,definition] of Object.entries<any>(group)){
 if(!["get","post","patch"].includes(method))continue;
 ++operations;
 if(path==="/governance/capabilities"){assert.equal(method,"get");continue;}
 const row=A45_OPERATIONS.find(x=>x.method===method.toUpperCase()&&x.path===path);
 assert.ok(row,path);
 const params=definition.parameters.map(ref);
 const headers=params.filter((x:any)=>x.in==="header").map((x:any)=>x.name);
 assert.equal(row.csrf,headers.includes("X-CSRF-Token"));
 assert.equal(row.idempotency==="required",headers.includes("Idempotency-Key"));
 assert.equal(row.ifMatch==="required",headers.includes("If-Match"));
 assert.equal(row.stepUp,headers.includes("X-SF-Step-Up"));
 assert.deepEqual([...row.query].sort(),params.filter((x:any)=>x.in==="query").map((x:any)=>x.name).sort());
 assert.equal(row.permission,definition["x-starfetch-permission"]);
 assert.ok(definition.responses[String(row.successStatus)]);
 const segments=path.replace(/\{\w+\}/g,id).slice(1).split("/");
 const hits=[matchA4Route(segments,row.method),matchA5Route(segments,row.method)].filter(v=>v.ok);
 assert.equal(hits.length,1,path);assert.equal(hits[0].operation,row.id);
 assert.equal(buildA45Query(row,{unknown:"1"}).ok,false);
}
assert.equal(operations,29);assert.equal(A45_OPERATIONS.length,28);
console.log("PASS — 29 operation paths including A2 capabilities match the 0.4.0 OpenAPI.");
for(const [file,f] of Object.entries<any>(fixtures)){
 const [method,path]=f.operation.split(" ");
 const schemaId=operationId040(method,path);assert.ok(schemaId,file);
 if(!validResponseSchema040(schemaId,f.status,f.response))failures.push(file+" official response schema");
 if(path==="/governance/capabilities")continue;
 const row=A45_OPERATIONS.find(x=>x.method===method&&x.path===path)!;assert.ok(row,file);
 const request=f.request??{};const body=request.body??{},match=request.headers?.["If-Match"]??null;
 const data=f.response.data;
 const params=Object.fromEntries(row.params.map(k=>[k,data?.target?.id??data?.quote?.[k]??data?.[k]]));
 if(f.status<300){
  if(request.body){mutations++;const verdict=validateA45Body(row.id,body);if(!verdict.ok)failures.push(file+" request: "+verdict.problem);else{
   assert.deepEqual(JSON.parse(serializeA45Body(row.id,body)),body);
   assert.equal(validateA45Body(row.id,{...body,unexpected:true}).ok,false,file);
  }}
  const accepted=validA45Response(row,f.status,f.response,params,body,match);
  if(!accepted)failures.push(file+" semantic response");else success++;
  if(file==="getInvestment.200.partially-redeemed.json"){
   const inconsistent=structuredClone(f.response);inconsistent.data.funding.amountMinor="25000000";
   assert.equal(validA45Response(row,f.status,inconsistent,params,body,match),false,"previous inconsistent response must remain rejected");negativeFixtureChecks++;
  }
  if(f.status!==202)assert.equal(validA45Response(row,f.status,{...f.response,data:{...f.response.data,unexpected:true}},params,body,match),false,"unexpected response key "+file);
 }else{const view=classifyA2Error(f.status,f.response);assert.equal(view.code,f.response.error.code,file);errors++;}
}
console.log({success,errors,mutations,negativeFixtureChecks,failures});
assert.equal(negativeFixtureChecks,1);assert.equal(mutations,13);assert.deepEqual(failures,[]);
for(const [action,b] of Object.entries(A45_STEP_UP_OPERATIONS)){
 const target=action==="LEDGER_ADJUSTMENT"?"NGN":id,version=action==="LEDGER_ADJUSTMENT"?0:3;
 assert.ok(verifyA45Binding(action,{...b,targetId:target,targetVersion:version},target,version));
 assert.equal(verifyA45Binding(action,{...b,targetId:target,targetVersion:version},target,version+1),false);
}
assert.equal(Object.keys(A45_STEP_UP_OPERATIONS).length,17);
assert.equal(A45_CHANGE_PERMISSIONS.length,16);
assert.equal(blockerLabel("UNRECOGNIZED_CODE").understood,false);
console.log("PASS — Official 0.4.0 responses and request bodies checked; corrected fixture accepted and old inconsistent response rejected; bound step-up and unknown blockers verified.");
