import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validCapabilitiesData040, validResponseSchema040 } from "../../lib/admin-api/a45-contract-040-validate";
import { authorizedProductDraftEdit040, type Scope } from "../../lib/admin-api/a45-policy";
import type { A45Resource } from "../../lib/admin-api/a45-contracts";
type Resource = A45Resource & {productId?:string;status?:string};
const fixtures=JSON.parse(readFileSync("tests/a45/contract-040/ADMIN_A4_A5_RESPONSE_FIXTURES_0.4.0.json","utf8")).fixtures;
const cap=fixtures["getCapabilities.200.json"].response.data as Scope;
const record=fixtures["createProduct.201.json"].response.data as Resource;
const actor=cap.viewer!.staffId, id=record.productId!, permissions=["products.draft"];
const check=(c:Scope=cap,a=actor,p:string[]=permissions,r:Resource=record,target=id,version=1)=>authorizedProductDraftEdit040(c,a,p,r,target,version);
assert.equal(validCapabilitiesData040(cap),true,"official capabilities data validates");
const bad=structuredClone(fixtures["getCapabilities.200.json"].response);
bad.data.actions.EDIT_DRAFT={request:true,decide:false,makerPermission:"products.draft",feature:"ENABLED"};
bad.data.actions.PRODUCT_APPROVE={request:true,decide:false,makerPermission:"products.draft",checkerPermission:"products.approve",feature:"ENABLED"};
assert.equal(validResponseSchema040("getCapabilities",200,bad),false,"missing checkerPermission causes rejection");
bad.data.actions.EDIT_DRAFT.checkerPermission="products.approve";
assert.equal(validResponseSchema040("getCapabilities",200,bad),true,"adding required checkerPermission explains schema rejection, not a valid direct-edit authorization design");
assert.equal(check(),true,"official DRAFT availability permits direct edit with independent viewer permission");
for(const [label,mutate] of [
 ["viewer mismatch",(c:Scope,r:Resource)=>{c.viewer!.staffId="00000000-0000-4000-8000-000000000999"}],
 ["missing capability permission",(c:Scope,r:Resource)=>{c.permissions=c.permissions!.filter(x=>x!=="products.draft")}],
 ["disabled product feature",(c:Scope,r:Resource)=>{(c.features as any).PRODUCTS_INVESTMENTS.state="UNAVAILABLE"}],
 ["blocked resource",(c:Scope,r:Resource)=>{r.availableActions.EDIT_DRAFT.state="BLOCKED"}],
 ["resource blockers",(c:Scope,r:Resource)=>{r.availableActions.EDIT_DRAFT.blockers=["PERMISSION_NOT_APPROVED"]}],
 ["non-draft",(c:Scope,r:Resource)=>{r.status="ACTIVE"}],
 ["stale etag",(c:Scope,r:Resource)=>{r.etag='"2"'}],
 ["conflicting checker",(c:Scope,r:Resource)=>{r.availableActions.EDIT_DRAFT.checkerPermission="products.approve"}],
] as [string,(c:Scope,r:Resource)=>void][]){const c=structuredClone(cap),r=structuredClone(record);mutate(c,r);assert.equal(check(c,actor,permissions,r),false,label);}
assert.equal(check(cap,actor,[],record),false,"session permission is also required");
assert.equal(check(cap,actor,permissions,record,"00000000-0000-4000-8000-000000000999"),false,"target id binding");
assert.equal(check(cap,actor,permissions,record,id,2),false,"version binding");
console.log("PASS official capability and reconstructed 502 schema diagnosis; direct draft permission and 11 denial cases");
