"use strict";
const {test}=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"), ts=require("typescript");
require.extensions[".ts"]=(m,file)=>m._compile(ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const {isPendingOperationalRoute: pending}=require("../../lib/admin-api/pending-operational-routes.ts");
const a45=JSON.parse(fs.readFileSync("tests/a45/contract-070/ADMIN_A4_A5_OPENAPI_0.7.0.json"));
const a67=JSON.parse(fs.readFileSync("tests/a67/contract-060/ADMIN_A6_A7_OPENAPI.json"));
const selected=new Set(["prepareWhtRemittanceBatch","requestWhtRemittanceChange"]);
test("two A4/A5 write operations are explicitly closed without forwarding",()=>{
 let count=0;
 for(const spec of [a45,a67])for(const [path,methods] of Object.entries(spec.paths))for(const [method,op] of Object.entries(methods)){
  if(!selected.has(op.operationId))continue;
  const parts=path.replace(/^\/admin\//,"/").slice(1).split("/").map(p=>p.startsWith("{")?"01234567-89ab-4def-8123-456789abcdef":p);
  assert.equal(pending(method.toUpperCase(),parts),true,op.operationId);count++;
 }
 assert.equal(count,2);
});
test("guard does not match unrelated routes, wrong methods or invalid identifiers",()=>{
 for(const [method,path] of [["GET","finance/summary"],["POST","finance/wht/schedule"],["GET","finance/balance-contract/not-a-uuid"],["GET","obligations/unexpected"],["GET","notifications/inbox"]]) assert.equal(pending(method,path.split("/")),false,path);
});
