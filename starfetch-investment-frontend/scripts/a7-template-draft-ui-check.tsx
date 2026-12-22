/** Component interaction check with mocked browser APIs and fetch. Not a browser or BFF test. */
import {act} from "react";
import {create,type ReactTestRenderer} from "react-test-renderer";
import assert from "node:assert/strict";
import {TemplateDraftForm} from "../components/admin/a7/TemplateDraftForm";
import {ViewerPermissionsProvider} from "../components/admin/live/ViewerPermissions";
const actor="00000000-0000-4000-8000-000000000901",id="fd8cd554-afce-41bf-be7c-e89d045f01b5",version="a9fdd7c1-eab5-4b4e-ba1d-22b7a255c1ac";
const values:Record<string,string|string[]>={key:"transactional.t21",name:"Synthetic update",category:"TRANSACTIONAL",title:"Synthetic title",body:"Hello {{headline}}",variables:["headline"],cta:"",email:""};
class FakeFormData {get(k:string){const v=values[k];return Array.isArray(v)?v[0]??null:v??null}getAll(k:string){const v=values[k];return v===undefined?[]:Array.isArray(v)?v:[v]}}
const mem=new Map<string,string>();const storage={getItem:(k:string)=>mem.get(k)??null,setItem:(k:string,v:string)=>{mem.set(k,v)},removeItem:(k:string)=>{mem.delete(k)}};
async function main(){Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true,window:{location:{origin:"https://admin.a45.test",assign:()=>{}}},document:{cookie:"__Host-sf_admin_csrf=synthetic-csrf"},sessionStorage:storage,FormData:FakeFormData});let req:{url:string;init:RequestInit}|null=null,fail=false;
 globalThis.fetch=(async(url,init)=>{req={url:String(url),init:init??{}};if(fail)throw new Error("synthetic network failure");return new Response(JSON.stringify({data:{id,versions:[{id:version,status:"DRAFT"}]},meta:{requestId:"synthetic"}}),{status:201,headers:{"content-type":"application/json"}})}) as typeof fetch;
 let tree:ReactTestRenderer;const render=async(perms:string[],template?:{id:string;name:string;version:number;etag:string})=>{await act(async()=>{tree=create(<ViewerPermissionsProvider staffId={actor} permissions={perms}><TemplateDraftForm template={template}/></ViewerPermissionsProvider>)});return tree!};
 const btn=(r:ReactTestRenderer,label:string)=>r.root.findAllByType("button").find(x=>x.children.includes(label));
 const doReview=async(r:ReactTestRenderer)=>act(async()=>r.root.findByType("form").props.onSubmit({preventDefault(){},currentTarget:{}}));
 let r=await render(["notifications.read"]);assert.equal(r.root.findAllByType("form").length,0,"permission must hide form");await act(async()=>r.unmount());
 r=await render(["notifications.read","notifications.templates.manage"]);await doReview(r);assert.ok(btn(r,"Create draft"));await act(async()=>btn(r,"Create draft")!.props.onClick());assert.ok(req);const first=req! as {url:string;init:RequestInit};assert.ok(first.url.endsWith("/api/admin-gateway/notifications/templates"));const body=JSON.parse(String(first.init.body));assert.equal(body.templateKey,"transactional.t21");assert.deepEqual(body.content.variables,["headline"]);assert.ok(new Headers(first.init.headers).get("idempotency-key"));assert.equal(mem.size,0,"confirmed result releases reservation");await act(async()=>r.unmount());
 req=null;r=await render(["notifications.templates.manage"],{id,name:"Synthetic update",version:2,etag:'"2"'});await doReview(r);fail=true;await act(async()=>btn(r,"Create draft")!.props.onClick());assert.ok(req);const second=req! as {url:string;init:RequestInit};assert.ok(second.url.endsWith(`/api/admin-gateway/notifications/templates/${id}/versions`));assert.deepEqual(Object.keys(JSON.parse(String(second.init.body))),["content"]);assert.equal(mem.size,1,"unknown outcome retains tab lock");assert.ok(r.root.findAllByProps({role:"alert"}).length);await act(async()=>r.unmount());
 r=await render(["notifications.templates.manage"],{id,name:"Synthetic update",version:2,etag:'"2"'});assert.equal(btn(r,"Review draft")?.props.disabled,true,"lock survives remount in same tab");await act(async()=>r.unmount());console.log("PASS: component interaction (mocked fetch/storage): permission gating, create/version paths, body and idempotency, success release, uncertain outcome same-tab lock. Not a desktop/mobile browser, BFF or backend test.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
