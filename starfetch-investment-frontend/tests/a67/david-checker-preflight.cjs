/** Offline readiness audit only. Opens no connection and cannot approve or send. */
const {execFileSync}=require('node:child_process'),fs=require('node:fs'),assert=require('node:assert/strict');
if(process.platform!=='linux')throw Error('Linux network-namespace inspection is required; no requests sent.');
if(process.env.NODE_ENV==='production')throw Error('Production mode refused; no requests sent.');
const ip=(...args)=>JSON.parse(execFileSync('ip',['-j',...args],{encoding:'utf8'}));
const links=ip('link','show'),v4=ip('route','show','table','all'),v6=ip('-6','route','show','table','all');
assert.ok(links.some(x=>x.ifname==='lo'),'loopback interface absent');
assert.ok(links.every(x=>x.ifname==='lo'),'non-loopback network interface present');
assert.ok([...v4,...v6].every(x=>x.dev==='lo'),'non-loopback route present');
const f=JSON.parse(fs.readFileSync('tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json','utf8')).fixtures;
const cases=[['requestNotificationSend.202','NOTIFICATION_SEND','notifications.approve'],['requestNotificationRetry.202','NOTIFICATION_RETRY','notifications.approve'],['requestNotificationSettingsChange.202','NOTIFICATION_SETTINGS_CHANGE','settings.change.approve']];
for(const [key,action,permission] of cases){const a=f[key].response.data,b=a.viewer.stepUp.approve;assert.equal(a.action,action);assert.equal(a.requiredCheckerPermission,permission);assert.equal(a.status,'PENDING');assert.equal(a.decisionMode,'MAKER_CHECKER');assert.ok(a.maker.staffId);assert.equal(b.operation,'governance.approve');assert.equal(b.targetType,'admin_approval_request');assert.equal(b.targetId,a.id);assert.equal(b.targetVersion,a.version);for(const viewport of ['desktop','mobile'])console.log(`READY_FOR_BACKEND ${action} ${viewport} permission=${permission} binding=fixture-checked`)}
console.log('OFFLINE_PREFLIGHT_ONLY: no browser, backend, MFA, socket, provider, queue, or mutation was exercised. A loopback-only namespace alone does not prove delivery incapability or prevent Unix-socket/IPC access.');
