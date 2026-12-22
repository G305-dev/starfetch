/** Component-only interaction; mocked fetch, no delivery or backend activity. */
import {act} from "react";
import {create,type ReactTestRenderer} from "react-test-renderer";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {NotificationReadViews} from "../components/admin/a7/ReadViews";
import {ViewerPermissionsProvider} from "../components/admin/live/ViewerPermissions";
const fixtures:Record<string,any>=JSON.parse(readFileSync("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json","utf8")).fixtures;
async function main(){Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true,window:{location:{origin:"https://admin.a45.test",assign:()=>{}}},document:{cookie:""}});const list=structuredClone(fixtures["listNotificationTemplates.200"].response),detail=structuredClone(fixtures["getNotificationTemplate.200"].response);list.data.items=[{...list.data.items[0],id:detail.data.id,eventType:"SUPPORT_REPLY",audience:"INVESTOR"}];list.data.total=1;detail.data.eventType="SUPPORT_REPLY";detail.data.audience="INVESTOR";let calls=0;
 globalThis.fetch=(async(url,init)=>{calls++;assert.equal(init?.method,"GET");const path=new URL(String(url)).pathname;const payload=path.endsWith('/templates')?list:path.endsWith('/templates/'+detail.data.id)?detail:null;assert.ok(payload,`unexpected request ${path}`);return new Response(JSON.stringify(payload),{status:200,headers:{"content-type":"application/json"}})}) as typeof fetch;
 let tree!:ReactTestRenderer;await act(async()=>{tree=create(<ViewerPermissionsProvider staffId="00000000-0000-4000-8000-000000000901" permissions={["notifications.read"]}><NotificationReadViews/></ViewerPermissionsProvider>)});
 const btn=(label:string)=>tree.root.findAllByType('button').find(x=>x.children.join("")===label);
 await act(async()=>{btn('Load templates')!.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))});assert.match(JSON.stringify(tree.toJSON()),/SUPPORT_REPLY/);assert.equal(calls,1);
 await act(async()=>{btn('Inspect')!.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))});const text=JSON.stringify(tree.toJSON());assert.match(text,/SUPPORT_REPLY/);assert.match(text,/committed staff support response/);assert.match(text,/approved SUPPORT_REPLY template/);assert.match(text,/not this view/);assert.equal(calls,2);await act(async()=>tree.unmount());console.log('PASS: template list and detail show SUPPORT_REPLY and approved-template context; only GETs issued (mocked component interaction).');
}
main().catch(e=>{console.error(e);process.exitCode=1});
