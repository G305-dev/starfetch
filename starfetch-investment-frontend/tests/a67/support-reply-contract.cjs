'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto'),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,f);
const priorRaw=fs.readFileSync('tests/a67/contract-060/ADMIN_A6_A7_OPENAPI.json'), revisedRaw=fs.readFileSync('tests/a67/contract-revised/ADMIN_A6_A7_OPENAPI.json'),fixtureRaw=fs.readFileSync('tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json');
const original=JSON.parse(priorRaw),revised=JSON.parse(revisedRaw),fixtures=JSON.parse(fixtureRaw),{A67_060_SCHEMAS}=require('../../lib/admin-api/a67-contract-060-schema.ts');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
test('revised contract is the supplied revision and only changes the declared support reply metadata and two response enums',()=>{
 assert.equal(hash(revisedRaw),'f944bd41f2e45666d35c4130cadf9176b3f2ed09c8c40aa6c4a7dd3f63ca56c4');
 assert.equal(hash(priorRaw),'c1d1cc44da0d8885ff8ec22c1640b6561e02c336bd912e2e051f506ccd6a5404');
 assert.equal(hash(fixtureRaw),'2f12790f1343faf51989cdd51e294fa8015d5991124823afcd51c62e63906736');
 assert.equal(fixtures.contractSha256,hash(priorRaw));assert.equal(Object.keys(fixtures.fixtures).length,95);
 for(const name of ['NotificationTemplateListItem','NotificationTemplateDetail']){
  const old=original.components.schemas[name].properties.eventType.enum,now=revised.components.schemas[name].properties.eventType.enum;
  assert.deepEqual(now,[...old.slice(0,-1),'SUPPORT_REPLY',null]);assert.deepEqual(A67_060_SCHEMAS[name].properties.eventType.enum,now);original.components.schemas[name].properties.eventType.enum=now;
 }
 const event=revised['x-starfetch-event-types'].find(e=>e.type==='SUPPORT_REPLY');assert.deepEqual(event,{type:'SUPPORT_REPLY',audience:'INVESTOR',source:'A8 staff support response committed (the ticket investor; needs an approved SUPPORT_REPLY template)'});
 original['x-starfetch-event-types']=revised['x-starfetch-event-types'];original['x-starfetch-declared-extension-events']=revised['x-starfetch-declared-extension-events'];assert.deepEqual(original,revised);
});
