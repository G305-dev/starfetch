// Run all stages even if one fails.
const {spawnSync}=require('node:child_process');
const stages=[
 ['0.5.1 contract conformance','npm',['run','test:admin-a45:contract']],
 ['fixture guard','npm',['run','test:admin-a45:fixtures']],
 ['regression','npm',['run','test:admin-a45:regression']],
 ['0.5.1 live contract and historical schema suites','node',['--test','tests/a45/contract-040-live.cjs','tests/a45/contract-040-blockers.cjs','tests/a45/contract-051-blockers.cjs','tests/a45/contract-040-schema.cjs','tests/a45/contract-040-capabilities.cjs']],
 ['0.5.1 signed BFF and security negatives','npm',['run','test:admin-a45:bff']],
 ['0.5.1 signed BFF replay of all official fixtures','node',['scripts/run-a2-strict-typescript-check.cjs','scripts/admin-a45-040-bff-replay.ts']],
];
let failed=0;
for(const [name,cmd,args] of stages){console.log('\n=== '+name+' ===');const r=spawnSync(cmd,args,{stdio:'inherit',shell:process.platform==='win32'});const ok=r.status===0;console.log('=== '+name+': '+(ok?'PASS':'FAIL '+(r.status??r.error?.message??r.signal))+' ===');if(!ok)failed++;}
console.log(`\n${stages.length} stages executed; ${failed} failed.`);process.exitCode=failed?1:0;
