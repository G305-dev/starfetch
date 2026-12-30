/** Merge individually accounted fixture evidence; no fixture data is modified. */
const fs=require('node:fs'),assert=require('node:assert/strict');
const [priorPath,logPath,outputPath]=process.argv.slice(2);
if(!priorPath||!logPath||!outputPath)throw Error('Usage: node scripts/a67-accounting-report.cjs <previous.tsv> <corrected.log> <output.tsv>');
const fixtures=JSON.parse(fs.readFileSync('tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json','utf8')).fixtures;
const rows=fs.readFileSync(priorPath,'utf8').trimEnd().split('\n');assert.equal(rows.shift(),'fixture\toperation\texpected_status\tpath_and_observed');
const old=new Map();for(const line of rows){const fields=line.split('\t');assert.equal(fields.length,4);assert.ok(!old.has(fields[0]),'duplicate previous fixture '+fields[0]);old.set(fields[0],fields)}
const fresh=new Map();for(const line of fs.readFileSync(logPath,'utf8').split('\n')){if(!line.startsWith('FIXTURE '))continue;const match=line.match(/^FIXTURE (\S+) (.+)$/);assert.ok(match);assert.ok(!fresh.has(match[1]),'duplicate new fixture '+match[1]);fresh.set(match[1],match[2]);assert.match(match[2],/(?:^| )MATCH(?: blocker=REQUEST_NOT_CANCELLABLE)?$/,'new fixture did not match '+match[1]);}
assert.equal(Object.keys(fixtures).length,95);assert.equal(old.size,95);assert.equal(fresh.size,20);
const corrections=new Set(['cancelCampaign.403.FORBIDDEN','cancelCampaign.422']);for(const name of corrections){assert.equal(fixtures[name].request.headers['X-SF-Step-Up'],undefined);assert.match(fresh.get(name)||'',/^CORRECTED_MOCK_SIGNED_UPSTREAM /)}
assert.match(fresh.get('cancelCampaign.403.STEP-UP-REQUIRED')||'',/^LOCAL /);
const out=['fixture\toperation\texpected_status\trequest_provenance\tevidence_source\tpath_and_observed'];
for(const [name,fixture] of Object.entries(fixtures)){const row=old.get(name);assert.ok(row,'missing previous fixture '+name);assert.equal(row[1],fixture.operation);assert.equal(Number(row[2]),fixture.status);const corrected=corrections.has(name),current=fresh.get(name);const provenance=corrected?'ORIGINAL_BACKEND_FIXTURE_UNCHANGED; SYNTHETIC_STEP_UP_ADDED_TO_MOCK_BFF_REQUEST':name==='cancelCampaign.403.STEP-UP-REQUIRED'?'ORIGINAL_BACKEND_FIXTURE_UNCHANGED; NO_STEP_UP':'ORIGINAL_BACKEND_FIXTURE_UNCHANGED; SEE_SOURCE_FOR_REQUEST_SETUP';out.push([name,fixture.operation,fixture.status,provenance,current?'corrected-fixtures.log':'prior_checkpoint',current||row[3]].join('\t'))}
fs.writeFileSync(outputPath,out.join('\n')+'\n');console.log(`PASS: ${out.length-1} uniquely accounted; ${fresh.size} targeted reruns, ${corrections.size} explicitly corrected mock requests, dedicated no-step-up retained; other cases retain prior checkpoint evidence.`);
