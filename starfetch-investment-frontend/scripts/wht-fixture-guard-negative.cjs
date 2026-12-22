// Probe the unchanged broad protections as well as the single pinned write-gate exception.
const fs=require('node:fs'),cp=require('node:child_process');
const p='lib/admin-api/wht-fixture-guard-probe.ts';
function refused(text,label){fs.writeFileSync(p,text);const r=cp.spawnSync(process.execPath,['scripts/run-a2-strict-typescript-check.cjs','scripts/a45-fixture-guard.ts'],{encoding:'utf8'});if(r.status===0)throw Error(label+' was incorrectly accepted');console.log('PASS guard rejected '+label);fs.unlinkSync(p)}
try{refused('export const bad = process.env.NEXT_PUBLIC_USE_FIXTURES;\n','public fixture switch');refused('export const bad = process.env.ADMIN_USE_MOCK_DATA;\n','private mock switch');refused('import data from "../../fixtures/contracts/A45_SYNTHETIC_FIXTURES.json"; export default data;\n','fixture import');}finally{try{fs.unlinkSync(p)}catch{}}
