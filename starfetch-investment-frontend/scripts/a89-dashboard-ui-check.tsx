/** Component interaction with intercepted fetch; no browser or real backend. */
import {act} from "react";
import {create,type ReactTestRenderer} from "react-test-renderer";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {A89DashboardTiles} from "../components/admin/a89/DashboardTiles";
const fixture=JSON.parse(readFileSync("tests/a89/contract-080/ADMIN_A8_A9_FIXTURES.json","utf8")).fixtures.DashboardSummary.value;
async function main(){Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true,window:{location:{origin:"https://admin.a45.test",assign:()=>{}}},document:{cookie:""}});let calls=0;
 globalThis.fetch=(async(url,init)=>{calls++;assert.equal(init?.method,"GET");assert.equal(new URL(String(url)).pathname,"/api/admin-gateway/a89/dashboard-summary");return new Response(JSON.stringify({data:fixture,meta:{}}),{status:200,headers:{"content-type":"application/json"}})}) as typeof fetch;
 let tree!:ReactTestRenderer;await act(async()=>{tree=create(<A89DashboardTiles/>)});assert.equal(calls,0,"no automatic call");const load=tree.root.findAllByType("button")[0];await act(async()=>{load.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))});const text=JSON.stringify(tree.toJSON());assert.equal(calls,1);for(const label of ["Pending approvals","Active staff","Security events (24 hours)","Active investment accounts","Open support tickets","Pending download requests","Queued exports","Financial positions"])assert.ok(text.includes(label),label);assert.match(text,/Unknown/);assert.match(text,/Unavailable/);assert.match(text,/"0"/);assert.ok(!text.includes("₦"));await act(async()=>tree.unmount());console.log("PASS dashboard component: eight backend tiles, visible verified zero, unknown/unavailable and no money; mocked GET only.");}
main().catch(e=>{console.error(e);process.exitCode=1});
