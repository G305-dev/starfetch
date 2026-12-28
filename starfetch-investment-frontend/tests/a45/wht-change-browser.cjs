// Isolated staff/finance read-only verification with an in-process synthetic backend.
// Run `npm run build` first. The production build avoids dev-mode route compilation
// stalls; all backend requests remain local, synthetic, and HMAC-checked.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),http=require("node:http"),https=require("node:https"),crypto=require("node:crypto"),cp=require("node:child_process"),assert=require("node:assert/strict");
const {chromium}=require("playwright");
const mode=process.env.WHT_ACTION||"AUTHORIZE";
if(!["AUTHORIZE","SETTLE","CANCEL","CORRECTION"].includes(mode))throw Error("invalid synthetic test action");
const scenario="wht-change-"+mode.toLowerCase();
const observed=k=>{
 if(k==="roles")return {items:[{roleKey:"OPERATIONS",latestVersion:1,effectiveVersion:null,latestStatus:"UNAPPROVED_BASELINE",etag:'"1"'}]};
 if(k==="roles/OPERATIONS")return {roleKey:"OPERATIONS",latestVersion:1,effectiveVersion:null,effectivePermissions:[],readAt:at(0),etag:'"1"',definitions:[{version:1,status:"UNAPPROVED_BASELINE",effective:false,effectiveAt:null,approval:null,permissions:["synthetic.baseline"]}]};
 if(k==="permissions")return {items:[{key:"accounts.read",grantable:true},{key:"synthetic.baseline",grantable:true}]};
 return {items:[],page:1,pageSize:25,total:0};
};
const fault=process.env.A45_VERIFY_FAULT||"";if(!["","version","hash"].includes(fault))throw Error("unknown verifier fault");
const option="CUSTOM_PARTIAL_PRINCIPAL";
const fixtures=Object.entries(JSON.parse(fs.readFileSync("tests/a45/contract-051/ADMIN_A4_A5_FIXTURES_0.5.1.json","utf8")).fixtures).map(([file,v])=>({file:file+".json",...v}));
const fx45=JSON.parse(fs.readFileSync("tests/a45/contract-070/ADMIN_A4_A5_FIXTURES.json","utf8")).fixtures;
const fx67=JSON.parse(fs.readFileSync("tests/a67/contract-060/ADMIN_A6_A7_FIXTURES.json","utf8")).fixtures;
const whtId="00000000-0000-4000-8000-000000001101";
const names={AUTHORIZE:"WHT_REMITTANCE_AUTHORIZE",SETTLE:"WHT_REMITTANCE_SETTLE",CANCEL:"WHT_REMITTANCE_CANCEL",CORRECTION:"WHT_REMITTANCE_CORRECTION"};
const checkerNames={AUTHORIZE:"finance.wht.approve",SETTLE:"transactions.settle.verify",CANCEL:"finance.wht.approve",CORRECTION:"finance.approve"};
const fixtureNames={AUTHORIZE:"requestWhtRemittanceChange.202.authorize",SETTLE:"requestWhtRemittanceChange.202.settle",CORRECTION:"requestWhtRemittanceChange.202.correction"};
const changeBody=mode==="CANCEL"?{action:names.CANCEL,reason:"Schedule was incorrect",reasonCode:"SCHEDULE_ERROR"}:structuredClone(fx45[fixtureNames[mode]].body.request.body);
const changeReceipt=mode==="CANCEL"?structuredClone(fx45[fixtureNames.AUTHORIZE].body):structuredClone(fx45[fixtureNames[mode]].body);
if(mode==="SETTLE"&&process.env.WHT_OUTCOME==="FAILED"){delete changeBody.evidence;changeBody.outcome="FAILED";changeBody.failureCode="PAYMENT_REJECTED";changeBody.evidenceReference="SYNTH-FAILED-001";const details=changeReceipt.response.data.details;for(const field of ["statementLineId","referenceMasked","valueDate"])delete details[field];details.outcome="FAILED";details.toStatus="FAILED";details.failureCode=changeBody.failureCode;details.evidenceReference=changeBody.evidenceReference;}
if(mode==="CANCEL"){changeReceipt.response.data.action=names.CANCEL;changeReceipt.response.data.reason=changeBody.reason;changeReceipt.response.data.details.action=names.CANCEL;changeReceipt.response.data.details.toStatus="CANCELLED";changeReceipt.response.data.details.reasonCode=changeBody.reasonCode;}
const batchFixture=structuredClone(fx45[mode==="CORRECTION"?"getWhtRemittanceBatch.200.posted":"getWhtRemittanceBatch.200.draft"].body);
if(mode==="SETTLE"){const d=batchFixture.response.data;d.status="AUTHORIZED";d.version=2;d.etag='"2"';for(const a of Object.values(names)){d.stepUp[a].targetVersion=2;d.availableActions[a]={state:"UNAVAILABLE",requiredPermission:"finance.wht.prepare",blockers:[]}}d.availableActions[names.SETTLE]={state:"AVAILABLE",requiredPermission:"finance.wht.prepare",checkerPermission:checkerNames.SETTLE,blockers:[]};}

function syntheticQuote(){return structuredClone(fixtures.find(f=>f.file==="getRolloverQuote.200.custom-partial.json"));}
const host="admin.a45.test",loop="127.0.0.1";let origin,upstreamPort,proxyPort,nextPort;
const key=crypto.randomBytes(32),verify=crypto.randomBytes(32).toString("base64url"),session=crypto.randomUUID(),csrf=crypto.randomUUID();
const actor="00000000-0000-4000-8000-000000000901",permissions=["admin.dashboard.read","products.read","products.draft","products.approve","investments.read","investments.prepare","investments.rollover.request","maturities.read","transactions.read","transactions.prepare","finance.read","finance.wht.prepare","finance.statement-import","finance.adjustment.request","finance.approve","accounts.read","investors.read","approvals.read","staff.read","staff.role.assign.request","notifications.read","campaigns.read"];
const hash=s=>crypto.createHash("sha256").update(s).digest("hex"),nonces=new Set(),seen=new Set();
let challenge, token, submitted=0,decided=0,approval,updatedInvestment,makerHash,verification=null;const challengeId=crypto.randomUUID();
const verifierSession=crypto.randomUUID(),verifierCsrf=crypto.randomUUID(),verifierActor="00000000-0000-4000-8000-000000000903";
const checkerSession=crypto.randomUUID(),checkerCsrf=crypto.randomUUID(),checkerActor="00000000-0000-4000-8000-000000000902";
function approvalFor(isChecker){const a=structuredClone(approval),allowed=isChecker&&!!verification&&a.status==="PENDING";const binding=k=>({operation:"governance."+k,targetType:"admin_approval_request",targetId:a.id,targetVersion:a.version});a.viewer={canApprove:allowed,canReject:allowed,canCancel:!isChecker&&a.status==="PENDING",blockedReason:allowed?null:isChecker?"NOT_PENDING":"SELF_APPROVAL",stepUp:allowed?{approve:binding("approve"),reject:binding("reject")}:{}};return a;}
let roleChallenge,roleToken; let approvalClosed=false; let roleReads=0; const financeBackendRequests=[];
const at=m=>new Date(Date.now()+m*60000).toISOString();
const result=(data,status=200)=>({status,response:{data,meta:{requestId:crypto.randomUUID()}}});
const failure=(code,status=404)=>({status,response:{error:{code,message:"Synthetic read unavailable",requestId:crypto.randomUUID()}}});
function route(req,raw){
 const u=new URL(req.url,origin),h=req.headers,H=k=>h["x-sf-admin-"+k],d=k=>h[k]?hash(h[k]):"-";
 const sessionFor=(h.cookie||"").replace("__Host-sf_admin_session=","");const noFinance=sessionFor===checkerSession;
 const canonical=["SF-ADMIN-HMAC-V1",H("key-id"),req.method,u.pathname,u.search.slice(1),H("timestamp"),H("nonce"),hash(raw),H("client-ip"),h["x-request-id"],H("activity"),hash("session:"+sessionFor),d("x-csrf-token"),d("x-sf-step-up"),d("if-match"),d("idempotency-key")].join("\n")+"\n";
 if(![session,checkerSession].includes(sessionFor)||nonces.has(H("nonce"))||H("signature")!=="v1="+crypto.createHmac("sha256",key).update(canonical).digest("hex")) return failure("NOT_FOUND");nonces.add(H("nonce"));const p=u.pathname.replace(/^\/api\/v1\/admin/,""); if(p.startsWith("/finance/")) financeBackendRequests.push({path:p,method:req.method,noFinance});
 if(req.method==="POST"){
  const body=JSON.parse(raw);
  if(p==="/finance/wht/remittance-batches"){assert.ok(h["idempotency-key"]);assert.deepEqual(body,fx45["prepareWhtRemittanceBatch.201"].body.request.body);submitted++;return structuredClone(fx45["prepareWhtRemittanceBatch.201"].body);}
  if(p==="/finance/wht/remittance-batches/00000000-0000-4000-8000-000000001101/change-requests"){assert.equal(h["if-match"],batchFixture.response.data.etag);assert.ok(h["idempotency-key"]);assert.equal(h["x-sf-step-up"],roleToken);assert.equal(roleChallenge.payloadHash,hash(raw));assert.deepEqual(body,changeBody);submitted++;return structuredClone(changeReceipt);}
  if(p==="/governance/step-up"&&body.operation==="governance.request."+names[mode]){roleChallenge=body;assert.equal(body.targetType,"wht_remittance_batch");assert.equal(body.targetId,"00000000-0000-4000-8000-000000001101");assert.equal(body.targetVersion,batchFixture.response.data.version);return result({challengeId,challengeExpiresAt:at(4),methods:["TOTP"]});}
  if(p==="/governance/step-up"){roleChallenge=body;if(body.operation==="governance.approve"){assert.equal(body.targetType,"admin_approval_request");assert.equal(body.targetId,"00000000-0000-4000-8000-000000000951");}else{assert.equal(body.operation,"governance.request.ROLE_DEFINITION_CHANGE");assert.equal(body.targetType,"staff_role");assert.equal(body.targetId,"OPERATIONS");assert.equal(body.targetVersion,1);}return result({challengeId,challengeExpiresAt:at(4),methods:["TOTP"]});}
  if(p==="/auth/step-up/verify"){assert.equal(body.code,"123456");roleToken=crypto.randomUUID();return result({stepUpToken:roleToken,expiresAt:at(3)});}
  if(p==="/approvals/00000000-0000-4000-8000-000000000951/approve"){assert.equal(roleChallenge.payloadHash,hash(raw));assert.equal(h["x-sf-step-up"],roleToken);approvalClosed=true;decided++;return {status:409,response:{error:{code:"CONFLICT",message:"Synthetic stale",context:{staleReason:"EFFECTIVE_VERSION_CHANGED"},requestId:crypto.randomUUID()}}};}
  if(p==="/roles/OPERATIONS/definition-changes"){assert.equal(h["if-match"],'"1"');assert.ok(h["idempotency-key"]);assert.equal(h["x-sf-step-up"],roleToken);assert.equal(roleChallenge.payloadHash,hash(raw));assert.deepEqual(body.permissions,["accounts.read"]);assert.equal(body.expectedEffectiveVersion,null);submitted++;if(process.env.ROLE_ACCEPTED==="1")return result({id:"00000000-0000-4000-8000-000000000952",action:"ROLE_DEFINITION_CHANGE",status:"PENDING",version:1,etag:'"1"',decisionMode:"MAKER_CHECKER",checker:null,target:{type:"staff_role",id:"OPERATIONS"},viewer:{canApprove:false,canReject:false,canCancel:true},details:{added:["accounts.read"],removed:[],baseVersion:null,expectedEffectiveVersion:null,effectiveVersionBinding:"BOUND"}},202);return failure(process.env.ROLE_EFFECTIVE_CONFLICT==="1"?"ROLE_EFFECTIVE_VERSION_STALE":"RESOURCE_VERSION_STALE",409);}
  return failure("FEATURE_UNAVAILABLE",503);
 }
 const a45Reads={"/finance/release-policy":"getReleasePolicy.200.production","/finance/opening-state":"getOpeningState.200.not-recorded","/finance/wht/schedule":"getWhtSchedule.200.eligible","/finance/wht/remittance-batches":"listWhtRemittanceBatches.200"};
 const a67Reads={"/finance/trial-balance":"getTrialBalance.200.AS-OF","/obligations":"listObligations.200","/notifications/channels":"getNotificationChannels.200","/notifications/templates":"listNotificationTemplates.200","/notifications/requests":"listNotificationRequests.200","/notifications/deliveries":"listNotificationDeliveries.200","/campaigns":"listCampaigns.200","/notifications/inbox":"listStaffInbox.200","/notifications/inbox/unread-count":"getStaffInboxUnreadCount.200"};
 if(p==="/finance/wht/remittance-batches/00000000-0000-4000-8000-000000001101")return structuredClone(batchFixture);
 if(a45Reads[p])return structuredClone(fx45[a45Reads[p]].body);
 if(a67Reads[p])return structuredClone(fx67[a67Reads[p]]);
 if(p==="/auth/session"){const idle=at(14);return result({staffId:actor,displayName:"SYNTHETIC TEST Reviewer",role:"STAFF",roles:["OPERATIONS"],permissions:noFinance?permissions.filter(p=>p!=="finance.wht.prepare"):permissions,mfaVerified:true,amr:["pwd","otp","mfa"],sessionExpiresAt:idle,idleExpiresAt:idle,absoluteExpiresAt:at(60),securityActionRequired:null,accountVersion:2});}
 if(p==="/governance/capabilities"){const f=structuredClone(fx45["getCapabilities.200"].body);f.response.data.permissions.push("staff.role.assign.request","finance.wht.prepare");for(const [key,action] of Object.entries(names))f.response.data.actions[action]={request:true,decide:false,makerPermission:"finance.wht.prepare",checkerPermission:checkerNames[key],feature:"ENABLED"};f.response.data.actions.ROLE_DEFINITION_CHANGE={request:true,decide:false,makerPermission:"staff.role.assign.request",checkerPermission:"staff.permissions.approve",feature:"ENABLED"};return f;}
 if(p==="/staff")return result({items:[],page:1,pageSize:25,total:0});
 if(process.env.WHT_APPROVAL_VIEW==="1"&&p==="/money-flow-verifications/00000000-0000-4000-8000-000000000951"){
  const state=process.env.WHT_VERIFY_STATE==="verified"?"verified":"pending";const status=structuredClone(fx45["getMoneyFlowVerification.200."+state].body);status.response.data.action=names[mode];if(status.response.data.verification){status.response.data.verification.action=names[mode];status.response.data.verification.targetType="wht_remittance_batch";status.response.data.verification.targetId=whtId;}return status;
 }
 if(process.env.WHT_APPROVAL_VIEW==="1"&&(p==="/approvals"||p==="/approvals/00000000-0000-4000-8000-000000000951")){
  const a=structuredClone(changeReceipt.response.data);if(process.env.WHT_APPROVAL_LEAK==="1")a.details.bankReference="SENSITIVE_REFERENCE_TEST";a.maker.staffId="00000000-0000-4000-8000-000000000903";a.viewer={canApprove:true,canReject:true,canCancel:true,blockedReason:null,stepUp:{approve:{operation:"governance.approve",targetType:"admin_approval_request",targetId:a.id,targetVersion:a.version},reject:{operation:"governance.reject",targetType:"admin_approval_request",targetId:a.id,targetVersion:a.version}}};return result(p==="/approvals"?{items:[a],page:1,pageSize:25,total:1}:a);
 }
 if(p==="/approvals"||p==="/approvals/00000000-0000-4000-8000-000000000951"){const a={id:"00000000-0000-4000-8000-000000000951",action:"ROLE_DEFINITION_CHANGE",status:"PENDING",version:1,etag:'"1"',decisionMode:"MAKER_CHECKER",emergency:false,target:{type:"staff_role",id:"SUPER_ADMIN",version:2},maker:{kind:"STAFF",staffId:"00000000-0000-4000-8000-000000000903",displayName:"Synthetic Maker"},checker:null,viewer:{canApprove:false,canReject:false,canCancel:false,blockedReason:"ROLE_CO_BENEFICIARY"},details:{added:["synthetic.grant"],removed:["synthetic.old"],baseVersion:2,expectedEffectiveVersion:2,effectiveVersionBinding:"BOUND"},reason:"Synthetic role expansion",requiredCheckerPermission:"staff.permissions.approve",createdAt:at(-2),expiresAt:at(60),decidedAt:null,executedAt:null};if(process.env.APPROVAL_STALE_TEST==="1"){a.viewer={canApprove:!approvalClosed,canReject:false,canCancel:false,blockedReason:approvalClosed?"NOT_PENDING":null,stepUp:{approve:{operation:"governance.approve",targetType:"admin_approval_request",targetId:a.id,targetVersion:1}}};if(approvalClosed){a.status="STALE";a.staleReason="EFFECTIVE_VERSION_CHANGED";}}return result(p==="/approvals"?{items:[a],page:1,pageSize:25,total:1}:a);}
 if(["/products","/investments","/transactions","/maturities"].includes(p)){const data=observed(p.slice(1));delete data.returnedItemCount;return result(data);}
 if(p==="/roles")return result(observed("roles"));
 if(p==="/roles/OPERATIONS"){const d=observed("roles/OPERATIONS");roleReads++;if((process.env.ROLE_SNAPSHOT_FAULT==="1"&&roleReads>1)||(process.env.ROLE_EFFECTIVE_CONFLICT==="1"&&submitted>0)){d.effectiveVersion=1;d.effectivePermissions=["synthetic.baseline"];Object.assign(d.definitions[0],{status:"APPROVED",effective:true,effectiveAt:"2026-12-18T00:00:00.000Z",approval:{kind:"SYNTHETIC"}});}return result(d);}
 if(p==="/permissions")return result(observed("permissions"));
 const financeFixtures={"/finance/summary":"getFinanceSummary.200.json","/finance/ledger":"listJournals.200.json","/finance/statements":"listStatements.200.json","/finance/reconciliation":"listReconciliationItems.200.json"};
 if(req.method==="GET"&&financeFixtures[p]){if(noFinance)return failure("FORBIDDEN",403);const f=structuredClone(fixtures.find(f=>f.file===financeFixtures[p]));if(p==="/finance/reconciliation"&&u.searchParams.get("status")){f.response.data.items=f.response.data.items.filter(item=>item.status===u.searchParams.get("status"));f.response.data.total=f.response.data.items.length;}return f;}
 return failure("RESOURCE_NOT_FOUND");
}
async function main(){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"sf-stage0-"));
 const cert=path.join(temp,"cert.pem"),privateKey=path.join(temp,"key.pem");
 cp.execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN="+host,"-addext","subjectAltName=DNS:"+host+",IP:"+loop,"-keyout",privateKey,"-out",cert],{stdio:"ignore"});
 const tls={cert:fs.readFileSync(cert),key:fs.readFileSync(privateKey)};
 const upstream=https.createServer(tls,async(req,res)=>{let bytes="";for await(const chunk of req)bytes+=chunk;const f=route(req,bytes);res.writeHead(f.status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(f.response));});
 const proxy=https.createServer(tls,(req,res)=>{
  if(req.headers.host!==host+":"+proxyPort){res.writeHead(404);return res.end();}
  const headers={...req.headers};
  for(const n of Object.keys(headers))if(n.startsWith("x-forwarded")||n.startsWith("x-sf-admin-")||["x-real-ip","x-test-address","x-sf-origin-verify"].includes(n))delete headers[n];
  const out=http.request({host:loop,port:nextPort,path:req.url,method:req.method,headers:{...headers,"x-forwarded-proto":"https","x-test-address":loop,"x-sf-origin-verify":verify}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
  out.on("error",()=>{res.writeHead(503);res.end();});req.pipe(out);
 });
 const listen=(server,port)=>new Promise((resolve,reject)=>server.once("error",reject).listen(port,loop,resolve));
 let next,browser;
 const stopNext=()=>{if(next&&next.exitCode===null)try{if(process.platform!=="win32")process.kill(-next.pid,"SIGTERM");else next.kill()}catch{}};
 const onSignal=()=>{stopNext();process.exit(130)};process.once("SIGINT",onSignal);process.once("SIGTERM",onSignal);
 try{
  await Promise.all([listen(upstream,0),listen(proxy,0)]);
  upstreamPort=upstream.address().port;proxyPort=proxy.address().port;origin="https://"+host+":"+proxyPort;
  const reservation=require("node:net").createServer();await listen(reservation,0);nextPort=reservation.address().port;await new Promise(r=>reservation.close(r));
  console.log("Isolated synthetic ports",{upstreamPort,proxyPort,nextPort});
  const env={...process.env,NODE_ENV:"development",ADMIN_WHT_PREPARE_SYNTHETIC_TEST_ONLY:"approved-v1",NEXT_TELEMETRY_DISABLED:"1",NODE_EXTRA_CA_CERTS:cert,ADMIN_STAFF_SESSION_COOKIE:"__Host-sf_admin_session",ADMIN_HOSTNAMES:host,PUBLIC_HOSTNAMES:"public.a45.test",ADMIN_STAFF_INTEGRATION_ENABLED:"approved-v1",ADMIN_RELEASE_APPROVED:"true",ADMIN_STAFF_GOVERNANCE_ENABLED:"approved-v1",ADMIN_INVESTOR_ACCOUNTS_ENABLED:"approved-v1",ADMIN_PRODUCTS_INVESTMENTS_ENABLED:"approved-v1",ADMIN_FINANCIAL_LEDGER_ENABLED:"approved-v1",ADMIN_NOTIFICATIONS_ENABLED:"approved-v1",ADMIN_CAMPAIGNS_ENABLED:"approved-v1",ADMIN_BACKEND_URL:"https://127.0.0.1:"+upstreamPort,ADMIN_BFF_HMAC_KEY_ID:"stage0-browser",ADMIN_BFF_HMAC_SECRET:key.toString("base64url"),ADMIN_CLIENT_IP_TRUST:"trusted-proxy",ADMIN_CLIENT_IP_PROXY_HEADER:"x-test-address",ADMIN_CLIENT_IP_PROXY_SECRET:verify};
  next=cp.spawn(process.execPath,[require.resolve("next/dist/bin/next"),"dev","-H",loop,"-p",String(nextPort)],{env,stdio:"inherit",detached:process.platform!=="win32"});
  for(let i=0;i<240;i++){if(next.exitCode!==null)throw Error("Next failed");try{await fetch("http://127.0.0.1:"+nextPort);break;}catch{await new Promise(r=>setTimeout(r,250));}}
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:["--no-proxy-server","--host-resolver-rules=MAP "+host+" "+loop]});
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:1024}});
  await context.route("**/*",async r=>{
   const request=r.request(),u=new URL(request.url());if(u.origin!==origin)return r.abort();
   const headers=await request.allHeaders();
   const response=await new Promise((resolve,reject)=>{
    const q=https.request({ca:tls.cert,hostname:loop,port:proxyPort,method:request.method(),path:u.pathname+u.search,headers:{...headers,host:u.host,"accept-encoding":"identity"}},res=>{const chunks=[];res.on("data",c=>chunks.push(c));res.on("end",()=>{const h={...res.headers};delete h.connection;delete h["transfer-encoding"];delete h["keep-alive"];resolve({status:res.statusCode,headers:Object.fromEntries(Object.entries(h).map(([k,v])=>[k,String(v)])),body:Buffer.concat(chunks)});});});q.on("error",reject);q.end(request.postDataBuffer()??undefined);
   });if(process.env.WHT_UNCERTAIN==="1"&&request.method()==="POST"&&u.pathname.endsWith("/change-requests")&&response.status===202){response.status=409;response.body=Buffer.from(JSON.stringify({error:{code:"CONFLICT",message:"Synthetic response lost after acceptance"}}));delete response.headers["content-length"]; }await r.fulfill(response);
  });
  await context.addCookies([{name:"__Host-sf_admin_session",value:session,url:origin,secure:true,httpOnly:true,sameSite:"Lax"},{name:"__Host-sf_admin_csrf",value:csrf,url:origin,secure:true,sameSite:"Lax"}]);
  const pg=await context.newPage(),pageErrors=[],badResponses=[];pg.on("pageerror",e=>pageErrors.push(e.message));pg.on("response",r=>{if(r.url().includes("/api/")&&r.status()>=400){console.log("API status",new URL(r.url()).pathname,r.status());badResponses.push(new URL(r.url()).pathname+" "+r.status());}});
  const out=process.env.A45_SHOTS||path.resolve("a45-stage0-evidence");fs.mkdirSync(out,{recursive:true});
  async function label(){await pg.evaluate(()=>{const e=document.createElement("div");e.textContent="SYNTHETIC TEST — NO PRODUCTION DATA";e.style.cssText="position:fixed;z-index:2147483647;top:0;right:0;background:white;color:black;border:2px solid red;font:bold 14px sans-serif;padding:6px";document.body.appendChild(e)})}
  async function shot(name){await label();await pg.screenshot({path:path.join(out,name+"-desktop.png"),fullPage:true});await pg.setViewportSize({width:390,height:844});await pg.screenshot({path:path.join(out,name+"-mobile.png"),fullPage:true});await pg.setViewportSize({width:1440,height:1024});}
  if(process.env.WHT_APPROVAL_VIEW==="1"){
   const refusal=process.env.WHT_APPROVAL_LEAK==="1"?pg.waitForResponse(r=>r.url().includes("/api/admin-gateway/approvals/")&&r.status()===502,{timeout:30000}):null;
   await pg.goto(origin+"/admin/approvals?approval=00000000-0000-4000-8000-000000000951",{waitUntil:"domcontentloaded",timeout:120000});
   if(process.env.WHT_APPROVAL_LEAK==="1"){
    const denied=await refusal;assert.ok(!(await denied.text()).includes("SENSITIVE_REFERENCE_TEST"));const text=await pg.locator("body").innerText();assert.ok(!text.includes("SENSITIVE_REFERENCE_TEST"));console.log("PASS unredacted WHT details blocked by signed gateway before browser relay.");return;
   }
   await pg.getByText("WHT approval details are read-only.",{exact:false}).waitFor({timeout:30000});
   if(mode==="AUTHORIZE"||mode==="CORRECTION")await pg.getByText(process.env.WHT_VERIFY_STATE==="verified"?"A verification record is present.":"No verification record is present.",{exact:false}).waitFor({timeout:30000});
   assert.equal(await pg.getByRole("button",{name:"Approve",exact:true}).count(),0);assert.equal(await pg.getByRole("button",{name:"Reject",exact:true}).count(),0);assert.equal(await pg.getByRole("button",{name:"Withdraw",exact:true}).count(),0);
   const text=await pg.locator("body").innerText();assert.ok(!text.includes("SYNTHREF7781"),"full reference must not appear in approval");if(mode==="SETTLE")assert.ok(text.includes("****7781"),"masked reference should appear");
   await label();await pg.screenshot({path:path.join(out,"approval-"+mode.toLowerCase()+(process.env.WHT_VERIFY_STATE==="verified"?"-verified":"")+"-desktop.png"),fullPage:true});await pg.setViewportSize({width:390,height:844});await pg.screenshot({path:path.join(out,"approval-"+mode.toLowerCase()+(process.env.WHT_VERIFY_STATE==="verified"?"-verified":"")+"-mobile.png"),fullPage:true});assert.deepEqual(pageErrors,[]);console.log("PASS "+mode+" read-only approval on desktop/mobile; no decision controls or full bank reference.");return;
  }
  await pg.goto(origin+"/admin/finance",{waitUntil:"domcontentloaded",timeout:120000});
  await pg.getByText("Prepare WHT draft — isolated synthetic testing only").waitFor({timeout:30000});
  await pg.getByRole("button",{name:"Load batches",exact:true}).click();await pg.getByRole("button",{name:"Inspect",exact:true}).first().click();
  await pg.getByRole("button",{name:"Load current action permissions"}).click({timeout:30000});const summaries=pg.locator("[aria-label=\"WHT change requests\"] summary");await summaries.first().waitFor({timeout:30000});const idx={AUTHORIZE:0,SETTLE:1,CANCEL:2,CORRECTION:3}[mode];await summaries.nth(idx).click();const actionGroup=summaries.nth(idx).locator("..");
  await actionGroup.getByLabel("Reason",{exact:true}).fill(changeBody.reason);
  if(mode==="CANCEL"||mode==="CORRECTION")await actionGroup.getByLabel("Reason code").selectOption(changeBody.reasonCode);
  if(mode==="SETTLE"&&changeBody.outcome==="POSTED"){await actionGroup.getByLabel("statementLineId").fill(changeBody.evidence.statementLineId);await actionGroup.getByLabel("bankReference").fill(changeBody.evidence.bankReference);await actionGroup.getByLabel("valueDate").fill(changeBody.evidence.valueDate);await actionGroup.getByLabel("evidenceReference",{exact:true}).fill(changeBody.evidence.evidenceReference);}else if(mode==="SETTLE"){await actionGroup.getByLabel("Outcome").selectOption("FAILED");await actionGroup.getByLabel("failureCode").fill(changeBody.failureCode);await actionGroup.getByLabel("failureReference").fill(changeBody.evidenceReference);}
  const labelText={AUTHORIZE:"authorize",SETTLE:"settle",CANCEL:"cancel batch",CORRECTION:"correct posted batch"}[mode];await actionGroup.getByRole("button",{name:"Review "+labelText}).click();await pg.getByText("Review ",{exact:false}).last().waitFor();
  const shown=await pg.getByLabel("Complete submitted intent").innerText();assert.deepEqual(JSON.parse(shown),changeBody,"review must show the exact complete request body");
  // Evidence must not retain full bank references, even synthetic ones. The exact unredacted intent was checked above, in memory only.
  const intent=pg.getByLabel("Complete submitted intent");const originalShown=await intent.innerText();if(mode==="SETTLE"&&changeBody.evidence?.bankReference)await intent.evaluate((node,ref)=>{node.textContent=(node.textContent||"").split(ref).join("[REDACTED FOR TEST EVIDENCE]")},changeBody.evidence.bankReference);
  await label();await pg.screenshot({path:path.join(out,"wht-"+mode.toLowerCase()+(process.env.WHT_OUTCOME==="FAILED"?"-failed":"")+"-desktop.png"),fullPage:true});await pg.setViewportSize({width:390,height:844});await pg.screenshot({path:path.join(out,"wht-"+mode.toLowerCase()+(process.env.WHT_OUTCOME==="FAILED"?"-failed":"")+"-mobile.png"),fullPage:true});await intent.evaluate((node,text)=>{node.textContent=text},originalShown);
  if(process.env.WHT_SUBMIT_VIEWPORT==="desktop")await pg.setViewportSize({width:1440,height:1024});
  await pg.getByRole("button",{name:"Authenticate and submit"}).click();await pg.getByLabel("Six-digit authenticator code").fill("123456",{timeout:30000});await pg.getByRole("button",{name:"Authorise and submit"}).click();
  if(process.env.WHT_UNCERTAIN==="1"){
   await pg.getByText("Outcome unconfirmed.",{exact:false}).waitFor({timeout:30000});assert.equal(submitted,1);assert.equal(await pg.getByRole("button",{name:"Load current action permissions"}).isDisabled(),true);
   await pg.reload({waitUntil:"domcontentloaded"});await pg.getByText("Prepare WHT draft — isolated synthetic testing only").waitFor({timeout:30000});await pg.getByRole("button",{name:"Load batches",exact:true}).click();await pg.getByRole("button",{name:"Inspect",exact:true}).first().click();await pg.getByText("A previous request may be unresolved.",{exact:false}).waitFor({timeout:30000});assert.equal(await pg.getByRole("button",{name:"Load current action permissions"}).isDisabled(),true);assert.equal(submitted,1);console.log("PASS synthetic accepted-then-conflict response remains locked after reload; no duplicate submission.");
  }else {await pg.getByText("is pending. No action is approved yet.",{exact:false}).waitFor({timeout:30000});assert.equal(submitted,1);console.log("PASS synthetic "+mode+" request via actual UI, MFA dialog and signed BFF; submission viewport="+(process.env.WHT_SUBMIT_VIEWPORT||"mobile")+", desktop/mobile review screenshots.");}assert.deepEqual(pageErrors,[]);

 }finally{process.removeListener("SIGINT",onSignal);process.removeListener("SIGTERM",onSignal);await browser?.close();if(next&&next.exitCode===null){try{if(process.platform!=="win32")process.kill(-next.pid,"SIGTERM");else next.kill();}catch{}await Promise.race([new Promise(r=>next.once("exit",r)),new Promise(r=>setTimeout(r,3000))]);if(next.exitCode===null)try{if(process.platform!=="win32")process.kill(-next.pid,"SIGKILL");else next.kill("SIGKILL")}catch{}}proxy.close();upstream.close();fs.rmSync(temp,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e.stack||e.message);process.exitCode=1});
