/** Component interaction with synthetic fetch; not a real browser/backend. */
import {act} from 'react';
import {create,type ReactTestRenderer} from 'react-test-renderer';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {Documents89,Support89,Reports89,Audit89,Settings89} from '../components/admin/a89/ReadPanels';
const f:Record<string,any>=JSON.parse(readFileSync('tests/a89/contract-080/ADMIN_A8_A9_FIXTURES.json','utf8')).fixtures;
const doc='ind_00000000-0000-4000-8000-000000000301',ticket='00000000-0000-4000-8000-000000000701',exp='00000000-0000-4000-8000-000000000801';
const routes:Record<string,string>={'documents':'DocumentPage.synthetic',[`documents/${doc}`]:'DocumentDetail',[`documents/${doc}/access-history`]:'DocumentAccessHistoryPage','support/tickets':'SupportTicketPage',[`support/tickets/${ticket}`]:'SupportTicketDetail',[`support/tickets/${ticket}/internal-notes`]:'SupportInternalNotePage','reports/catalogue':'ReportCatalogue',[`reports/exports/${exp}`]:'ExportJob.ready','audit-logs':'AuditEventPage','audit-logs/verify':'AuditChainStatus',[`audit-logs/exports/${exp}`]:'ExportJob.queued_audit','settings':'SettingsView','settings/integration-status':'IntegrationStatus'};
async function main(){Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true,window:{location:{origin:'https://admin.a45.test',assign:()=>{}}},document:{cookie:''}});const seen=new Set<string>();globalThis.fetch=(async(url,init)=>{assert.equal(init?.method,'GET');const path=new URL(String(url)).pathname.replace('/api/admin-gateway/a89/','');assert.ok(routes[path],path);seen.add(path);return new Response(JSON.stringify({data:f[routes[path]].value,meta:{}}),{status:200,headers:{'content-type':'application/json'}})}) as typeof fetch;
 let t!:ReactTestRenderer;await act(async()=>{t=create(<><Documents89/><Support89/><Reports89/><Audit89/><Settings89/></>)});
 const buttons=(name:string)=>t.root.findAllByType('button').filter(b=>b.children.join('')===name);async function click(name:string,index=0){const b=buttons(name)[index];assert.ok(b,`${name} ${index}`);await act(async()=>{b.props.onClick();await new Promise(r=>setTimeout(r,0))})}
 await click('Load documents');await click('Inspect');await click('Load access history');assert.match(JSON.stringify(t.toJSON()),/not proof of download/);
 await click('Load tickets');await click('Inspect',1);await click('Load separately authorized internal notes');
 await click('Load report catalogue');assert.match(JSON.stringify(t.toJSON()),/activatedAt/);
 const fields=t.root.findAll(x=>x.type==='input'&&x.props.placeholder==='Export UUID');assert.equal(fields.length,2);for(const field of fields)await act(async()=>field.props.onChange({target:{value:exp}}));await click('Check export',0);await click('Check export',1);assert.match(JSON.stringify(t.toJSON()),/operator-run worker/);
 await click('Load audit events');await click('Verify chain');await click('Load settings');await click('Load integration status');assert.match(JSON.stringify(t.toJSON()),/mfa Required/);assert.equal(seen.size,13);await act(async()=>t.unmount());console.log('PASS five read panels issue all 13 expected synthetic GETs; no POST, no real browser/backend.');}
main().catch(e=>{console.error(e);process.exitCode=1});
