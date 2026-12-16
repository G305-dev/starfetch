// Isolated 0.4.0 repeated-partial maker submission; no external backend. Real HTTPS proxy + frontend BFF + HMAC;
// replay David's synthetic examples only. No production or real backend allowed.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),http=require("node:http"),https=require("node:https"),crypto=require("node:crypto"),cp=require("node:child_process"),assert=require("node:assert/strict");
const {chromium}=require("playwright");
const scenario=process.env.A45_CASE||"repeated",fault=process.env.A45_FAULT||"";
if(!["","quote","stale","duplicate","uncertain"].includes(fault))throw Error("Unknown synthetic fault");
if(!["full","partial","repeated"].includes(scenario))throw Error("Unknown synthetic case");
const quoteFile={full:"getRedemptionQuote.200.full.json",partial:"getRedemptionQuote.200.partial.json",repeated:"getRedemptionQuote.200.repeated-partial.json"}[scenario];
const fixtures=Object.entries(JSON.parse(fs.readFileSync("tests/a45/contract-051/ADMIN_A4_A5_FIXTURES_0.5.1.json","utf8")).fixtures).map(([file,v])=>({file:file+".json",...v}));
const host="admin.a45.test",loop="127.0.0.1";let origin,upstreamPort,proxyPort,nextPort;
const key=crypto.randomBytes(32),verify=crypto.randomBytes(32).toString("base64url"),session=crypto.randomUUID(),csrf=crypto.randomUUID();
const actor="00000000-0000-4000-8000-000000000901",permissions=["admin.dashboard.read","products.read","products.draft","products.approve","investments.read","investments.prepare","investments.redemption.request","maturities.read","transactions.read","transactions.prepare","finance.read","finance.statement-import","finance.adjustment.request","finance.approve","accounts.read","investors.read","approvals.read"];
const hash=s=>crypto.createHash("sha256").update(s).digest("hex"),nonces=new Set(),seen=new Set();
let challenge, token, submitted=0,decided=0,approval,updatedInvestment,firstKey,firstBytes;const challengeId=crypto.randomUUID();
let makerHash,verification=null;const verifierSession=crypto.randomUUID(),verifierCsrf=crypto.randomUUID(),verifierActor="00000000-0000-4000-8000-000000000903";
const checkerSession=crypto.randomUUID(),checkerCsrf=crypto.randomUUID(),checkerActor="00000000-0000-4000-8000-000000000902";
function approvalFor(isChecker){const a=structuredClone(approval),allowed=isChecker&&!!verification&&a.status==="PENDING";const binding=k=>({operation:"governance."+k,targetType:"admin_approval_request",targetId:a.id,targetVersion:a.version});a.viewer={canApprove:allowed,canReject:allowed,canCancel:!isChecker&&a.status==="PENDING",blockedReason:allowed?null:isChecker?"NOT_PENDING":"SELF_APPROVAL",stepUp:allowed?{approve:binding("approve"),reject:binding("reject")}:{}};return a;}
const at=m=>new Date(Date.now()+m*60000).toISOString();
const result=(data,status=200)=>({status,response:{data,meta:{requestId:crypto.randomUUID()}}});
const failure=(code,status=404)=>({status,response:{error:{code,message:"Synthetic read unavailable",requestId:crypto.randomUUID()}}});
function route(req,raw){
 const u=new URL(req.url,origin),h=req.headers,H=k=>h["x-sf-admin-"+k],d=k=>h[k]?hash(h[k]):"-";
 const sessionFor=(h.cookie||"").replace("__Host-sf_admin_session=","");const isChecker=sessionFor===checkerSession,isVerifier=sessionFor===verifierSession;const staff=isChecker?checkerActor:isVerifier?verifierActor:actor;
 const canonical=["SF-ADMIN-HMAC-V1",H("key-id"),req.method,u.pathname,u.search.slice(1),H("timestamp"),H("nonce"),hash(raw),H("client-ip"),h["x-request-id"],H("activity"),hash("session:"+sessionFor),d("x-csrf-token"),d("x-sf-step-up"),d("if-match"),d("idempotency-key")].join("\n")+"\n";
 const sig="v1="+crypto.createHmac("sha256",key).update(canonical).digest("hex");
 if(![session,checkerSession,verifierSession].includes(sessionFor)||!H("nonce")||nonces.has(H("nonce"))||H("signature")!==sig||H("content-sha256")!==hash(raw)){console.log("Synthetic HMAC rejection",u.pathname,{cookie:[session,checkerSession,verifierSession].includes(sessionFor),nonce:!!H("nonce"),reused:nonces.has(H("nonce")),signature:H("signature")===sig,body:H("content-sha256")===hash(raw)});return failure("NOT_FOUND");}
 nonces.add(H("nonce"));
 const p=u.pathname.replace(/^\/api\/v1\/admin/,"");
 if(req.method!=="GET"){
  const body=JSON.parse(raw);
  if(p==="/governance/step-up"){challenge={...body,staff};return result({challengeId,challengeExpiresAt:at(4),methods:["TOTP"]});}
  if(p==="/auth/step-up/verify"&&body.challengeId===challengeId&&body.code==="123456"&&challenge?.staff===staff){token=crypto.randomUUID();return result({stepUpToken:token,expiresAt:at(3)});}
  if(p==="/investments/00000000-0000-4000-8000-000000000303/change-requests"){
   assert.equal(staff,actor);assert.equal(h["if-match"],'"'+fixtures.find(f=>f.file===quoteFile).response.data.quote.investmentVersion+'"');assert.ok(h["idempotency-key"]);assert.equal(h["x-sf-step-up"],token);assert.equal(challenge.payloadHash,hash(raw));assert.equal(challenge.targetVersion,fixtures.find(f=>f.file===quoteFile).response.data.quote.investmentVersion);assert.equal(challenge.operation,"governance.request.INVESTMENT_REDEMPTION");assert.equal(body.action,"INVESTMENT_REDEMPTION");
   const q=fixtures.find(f=>f.file===quoteFile).response.data.quote;assert.equal(body.quoteHash,q.quoteHash);assert.equal(body.principalMinor,q.principalMinor);makerHash=hash(raw);token=null;submitted++;
   if(fault){if(fault==="uncertain"){if(submitted===1){firstKey=h["idempotency-key"];firstBytes=raw;return failure("UPSTREAM_UNREACHABLE",502)}assert.equal(h["idempotency-key"],firstKey);assert.equal(raw,firstBytes);}else{const name={quote:"requestInvestmentChange.422.quote-changed.json",stale:"requestInvestmentChange.409.stale.json",duplicate:"requestInvestmentChange.409.pending.json"}[fault];return structuredClone(fixtures.find(f=>f.file===name));}}
   const receipt=structuredClone(fixtures.find(f=>f.file==="requestInvestmentChange.202.redemption-partial.json"));receipt.response.data.reason=body.reason;receipt.response.data.createdAt=at(0);receipt.response.data.expiresAt=at(60);receipt.response.data.target.version=q.investmentVersion;Object.assign(receipt.response.data.details,{quoteHash:q.quoteHash,principalMinor:q.principalMinor,redemptionType:q.redemptionType,outstandingBeforeMinor:q.outstandingBeforeMinor,outstandingAfterMinor:q.outstandingAfterMinor,toStatus:q.redemptionType==="FULL"?"REDEEMED":"BOOKED"});approval=structuredClone(receipt.response.data);return receipt;
  }
  if(approval&&p==="/money-flow-verifications"){
   assert.equal(staff,verifierActor);assert.notEqual(staff,approval.maker.staffId);assert.equal(h["x-sf-step-up"],token);assert.ok(h["idempotency-key"]);assert.equal(challenge.operation,"finance.money-flow.verify");assert.equal(challenge.targetId,approval.id);assert.equal(challenge.targetVersion,approval.version);assert.equal(challenge.payloadHash,hash(raw));assert.equal(body.requestPayloadHash,makerHash);assert.equal(body.approvalRequestId,approval.id);assert.equal(verification,null);token=null;
   const v=structuredClone(fixtures.find(f=>f.file==="verifyMoneyFlow.201.json").response.data);
   Object.assign(v,{approvalRequestId:approval.id,action:approval.action,targetType:approval.target.type,targetId:approval.target.id,targetVersion:approval.target.version,requestPayloadHash:makerHash,verifiedByStaffId:staff,makerStaffId:approval.maker.staffId,reason:body.reason,verifiedAt:at(0)});verification=v;return result(v,201);
  }
  if(approval&&p==="/approvals/"+approval.id+"/approve"){
   assert.equal(staff,checkerActor);assert.ok(verification);assert.notEqual(staff,verification.verifiedByStaffId);assert.notEqual(staff,approval.maker.staffId);assert.equal(h["if-match"],'"1"');assert.ok(h["idempotency-key"]);assert.equal(h["x-sf-step-up"],token);assert.equal(challenge.payloadHash,hash(raw));assert.equal(challenge.operation,"governance.approve");assert.equal(challenge.targetId,approval.id);assert.equal(challenge.targetVersion,1);token=null;
   Object.assign(approval,{status:"APPROVED",version:2,etag:'"2"',checker:{kind:"STAFF",staffId:checkerActor,displayName:"Synthetic Checker"},decisionReason:body.reason,decidedAt:at(0),executedAt:at(0)});decided++;
   const q=fixtures.find(f=>f.file===quoteFile).response.data.quote;
   updatedInvestment=structuredClone(fixtures.find(f=>f.file==="getInvestment.200.partially-redeemed.json").response.data);updatedInvestment.productTermVersionId=q.productTermVersionId;updatedInvestment.terms.productTermVersionId=q.productTermVersionId;updatedInvestment.terms.contentHash=q.termContentHash;
   const version=q.investmentVersion+1;Object.assign(updatedInvestment,{version,etag:'"'+version+'"',status:q.redemptionType==="FULL"?"REDEEMED":"BOOKED",currentValueMinor:q.outstandingAfterMinor,outstandingPrincipalMinor:q.redemptionType==="FULL"?null:q.outstandingAfterMinor,closedAt:q.redemptionType==="FULL"?at(0):null,redeemedPrincipalMinor:(BigInt(updatedInvestment.requestedAmountMinor)-BigInt(q.outstandingAfterMinor)).toString()});updatedInvestment.maturity.principalMinor=q.redemptionType==="FULL"?q.outstandingBeforeMinor:q.outstandingAfterMinor;updatedInvestment.maturity.status=q.redemptionType==="FULL"?"REDEEMED":"SCHEDULED";updatedInvestment.maturity.expectedReturnMinor=q.remainingExpectedReturnMinor;for(const b of Object.values(updatedInvestment.stepUp))b.targetVersion=version;
   return result(approvalFor(true));
  }
  return failure("FEATURE_UNAVAILABLE",503);
 }
 if(p==="/auth/session"){const idle=at(14);return result({staffId:staff,displayName:"SYNTHETIC TEST Reviewer",role:"STAFF",roles:["OPERATIONS"],permissions:isChecker?[...permissions,"investments.redemption.approve"]:isVerifier?[...permissions,"money-flows.verify"]:permissions,mfaVerified:true,amr:["pwd","otp","mfa"],sessionExpiresAt:idle,idleExpiresAt:idle,absoluteExpiresAt:at(60),securityActionRequired:null,accountVersion:2});}
 if(p==="/governance/capabilities"){const f=structuredClone(fixtures.find(f=>f.file==="getCapabilities.200.json"));if(isChecker){f.response.data.viewer.staffId=checkerActor;f.response.data.permissions.push("investments.redemption.approve");f.response.data.actions.INVESTMENT_REDEMPTION.request=false;f.response.data.actions.INVESTMENT_REDEMPTION.decide=true;}return f;}
  if(approval&&p==="/money-flow-verifications/"+approval.id){
  const canVerify=isVerifier&&!verification;return result({approvalRequestId:approval.id,action:approval.action,required:true,requestStatus:approval.status,requestVersion:approval.version,requestPayloadHash:makerHash,verification,canVerify,blockers:verification?["VERIFICATION_ALREADY_RECORDED"]:canVerify?[]:["VERIFIER_NOT_INDEPENDENT"],requiredPermission:"money-flows.verify",stepUp:canVerify?{operation:"finance.money-flow.verify",targetType:"admin_approval_request",targetId:approval.id,targetVersion:approval.version}:null});
 }
 if(approval&&p==="/approvals")return result({items:[approvalFor(isChecker)],page:1,pageSize:25,total:1});
 if(approval&&p==="/approvals/"+approval.id)return result(approvalFor(isChecker));
 if(updatedInvestment&&p==="/investments/"+updatedInvestment.investmentId)return result(updatedInvestment);
 if(p==="/investments/00000000-0000-4000-8000-000000000303"&&!updatedInvestment){
  const f=structuredClone(fixtures.find(x=>x.file==="getInvestment.200.partially-redeemed.json"));const q=fixtures.find(x=>x.file===quoteFile).response.data.quote;f.response.data.productTermVersionId=q.productTermVersionId;f.response.data.terms.productTermVersionId=q.productTermVersionId;f.response.data.terms.contentHash=q.termContentHash;Object.assign(f.response.data,{version:q.investmentVersion,etag:'"'+q.investmentVersion+'"',currentValueMinor:q.outstandingBeforeMinor,outstandingPrincipalMinor:q.outstandingBeforeMinor,redeemedPrincipalMinor:(BigInt(f.response.data.requestedAmountMinor)-BigInt(q.outstandingBeforeMinor)).toString()});f.response.data.maturity.principalMinor=q.outstandingBeforeMinor;for(const b of Object.values(f.response.data.stepUp))b.targetVersion=q.investmentVersion;if(scenario!=="repeated")f.response.data.redemptions=[];seen.add(f.file);return f;
 }
 if(p.endsWith("/redemption-quote")){const f=fixtures.find(x=>x.file===quoteFile);seen.add(f.file);return f;}
 const hit=fixtures.find(f=>f.status===200&&f.operation.startsWith("GET ")&&!f.file.includes(".empty.")&&!f.file.includes(".draft-blocked.")&&!f.file.includes(".withdrawal-pending-settlement.")&&f.operation.slice(4).replace(/\{(\w+)\}/g,(_,k)=>(f.response.data.quote?.[k]??f.response.data[k]))===p);
 if(hit){seen.add(hit.file);return hit;}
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
  const env={...process.env,NODE_ENV:"development",NEXT_TELEMETRY_DISABLED:"1",NODE_EXTRA_CA_CERTS:cert,ADMIN_STAFF_SESSION_COOKIE:"__Host-sf_admin_session",ADMIN_HOSTNAMES:host,PUBLIC_HOSTNAMES:"public.a45.test",ADMIN_STAFF_INTEGRATION_ENABLED:"approved-v1",ADMIN_RELEASE_APPROVED:"true",ADMIN_STAFF_GOVERNANCE_ENABLED:"approved-v1",ADMIN_INVESTOR_ACCOUNTS_ENABLED:"approved-v1",ADMIN_PRODUCTS_INVESTMENTS_ENABLED:"approved-v1",ADMIN_FINANCIAL_LEDGER_ENABLED:"approved-v1",ADMIN_BACKEND_URL:"https://127.0.0.1:"+upstreamPort,ADMIN_BFF_HMAC_KEY_ID:"stage0-browser",ADMIN_BFF_HMAC_SECRET:key.toString("base64url"),ADMIN_CLIENT_IP_TRUST:"trusted-proxy",ADMIN_CLIENT_IP_PROXY_HEADER:"x-test-address",ADMIN_CLIENT_IP_PROXY_SECRET:verify};
  next=cp.spawn(process.execPath,[require.resolve("next/dist/bin/next"),"dev","-H",loop,"-p",String(nextPort)],{env,stdio:"inherit",detached:process.platform!=="win32"});
  for(let i=0;i<240;i++){if(next.exitCode!==null)throw Error("Next failed");try{await fetch("http://127.0.0.1:"+nextPort);break;}catch{await new Promise(r=>setTimeout(r,250));}}
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:["--no-proxy-server","--host-resolver-rules=MAP "+host+" "+loop]});
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:1024}});
  await context.route("**/*",async r=>{
   const request=r.request(),u=new URL(request.url());if(u.origin!==origin)return r.abort();
   const headers=await request.allHeaders();
   const response=await new Promise((resolve,reject)=>{
    const q=https.request({ca:tls.cert,hostname:loop,port:proxyPort,method:request.method(),path:u.pathname+u.search,headers:{...headers,host:u.host,"accept-encoding":"identity"}},res=>{const chunks=[];res.on("data",c=>chunks.push(c));res.on("end",()=>{const h={...res.headers};delete h.connection;delete h["transfer-encoding"];delete h["keep-alive"];resolve({status:res.statusCode,headers:Object.fromEntries(Object.entries(h).map(([k,v])=>[k,String(v)])),body:Buffer.concat(chunks)});});});q.on("error",reject);q.end(request.postDataBuffer()??undefined);
   });await r.fulfill(response);
  });
  await context.addCookies([{name:"__Host-sf_admin_session",value:session,url:origin,secure:true,httpOnly:true,sameSite:"Lax"},{name:"__Host-sf_admin_csrf",value:csrf,url:origin,secure:true,sameSite:"Lax"}]);
  const pg=await context.newPage(),pageErrors=[],badResponses=[];pg.on("pageerror",e=>pageErrors.push(e.message));pg.on("response",r=>{if(r.url().includes("/api/")&&r.status()>=400){console.log("API status",new URL(r.url()).pathname,r.status());badResponses.push(new URL(r.url()).pathname+" "+r.status());}});
  const out=process.env.A45_SHOTS||path.resolve("a45-stage0-evidence");fs.mkdirSync(out,{recursive:true});
  const views=[
   ["products","getProduct.200.json","productId","productReference"],["investments","getInvestment.200.partially-redeemed.json","investmentId","investmentReference"],["maturities","getMaturity.200.json","maturityId","investmentReference"],["transactions","getTransaction.200.json","transactionId","transactionReference"],["finance","getFinanceSummary.200.json",null,null],["finance/ledger","getJournal.200.json","journalId","journalReference"],["finance/statements","getStatement.200.json","statementId","statementReference"],["finance/reconciliation","getReconciliationItem.200.json","itemId","itemId"]
  ];
  for(const [route,file,param,reference] of views.filter(v=>!process.env.A45_VIEW || v[0]===process.env.A45_VIEW)){
   const item=fixtures.find(f=>f.file===file).response.data;
   const url=origin+"/admin/"+route+(param?"?"+(route==="finance/ledger"?"journal":"record")+"="+item[param]:"");
   await pg.setViewportSize({width:1440,height:1024});
   const navigation=await pg.goto(url,{waitUntil:"domcontentloaded",timeout:120000});
   console.log("Navigation",route,navigation?.status(),new URL(pg.url()).pathname);
   if(!navigation?.ok()||new URL(pg.url()).pathname!=="/admin/"+route)throw Error("Navigation failed or redirected: "+navigation?.status()+" "+new URL(pg.url()).pathname);
   if(["finance/statements","finance/reconciliation"].includes(route)){
    const key=route.endsWith("statements")?item.statementReference:item.itemId;
    const row=pg.locator("tr").filter({hasText:key});await row.waitFor({timeout:20000});await row.getByRole("button",{name:"Open"}).click();
   }
   if(reference)await pg.getByText(item[reference],{exact:false}).first().waitFor({timeout:20000}).catch(async e=>{console.log("Body excerpt", (await pg.locator("body").innerText()).slice(0,4000));throw e;});else await pg.getByText("Posted totals by currency",{exact:true}).waitFor({timeout:20000});
   await pg.waitForTimeout(700);assert.ok(seen.has(file),"Detail request not observed "+file);
   if(route==="investments"){
    const section=pg.getByRole("region",{name:"Backend quote preview"});
    if(scenario!=="full")await section.getByLabel(/Principal \(blank for full\)/).fill("100000");
    const quoted=pg.waitForResponse(r=>r.url().includes("redemption-quote")&&r.status()===200);await section.getByRole("button",{name:"Request quote"}).click();await quoted;
    await section.getByLabel("Reason for independent review").fill("Synthetic redemption "+scenario);
    await section.getByRole("button",{name:"Review approval request"}).click();
    await section.getByRole("button",{name:"Authenticate and request approval"}).click();
    await pg.locator('input[maxlength="6"],input[inputmode="numeric"]').last().fill("123456");
    const filed=pg.waitForResponse(r=>r.url().includes("change-requests")&&r.request().method()==="POST");
    await pg.getByRole("button",{name:"Authorise and submit"}).click();const outcome=await filed;
    if(fault){assert.equal(outcome.status(),{quote:422,stale:409,duplicate:409,uncertain:502}[fault]);await section.getByText(fault==="uncertain"?"Outcome unknown. Check the approval list; retry only this exact request.":"The record or quote changed. Reload before reviewing another request.",{exact:false}).waitFor({timeout:15000});await pg.waitForTimeout(400);assert.equal(submitted,1,"no automatic retry");assert.equal(await section.getByRole("button",{name:"Authenticate and request approval"}).count(),0);console.log("PASS "+fault+" outcome prevents automatic or new-intent retry; no approval attempted");
     if(fault==="uncertain"){await section.getByRole("button",{name:"Retry exact request with fresh authentication"}).click();await pg.locator('input[maxlength="6"],input[inputmode="numeric"]').last().fill("123456");const retry=pg.waitForResponse(r=>r.url().includes("change-requests")&&r.request().method()==="POST");await pg.getByRole("button",{name:"Authorise and submit"}).click();assert.equal((await retry).status(),202);assert.equal(submitted,2);await section.getByText("Request filed for independent approval.",{exact:false}).waitFor({timeout:15000});console.log("PASS uncertain retry reused identical bytes and idempotency key with fresh step-up");}return;}
    assert.equal(outcome.status(),202);assert.equal(submitted,1);
    await section.getByText("Request filed for independent approval.",{exact:false}).waitFor({timeout:15000});
    await pg.evaluate(()=>{const e=document.createElement("div");e.textContent="SYNTHETIC TEST — NO REAL FINANCIAL DATA";e.style.cssText="position:fixed;z-index:2147483647;top:0;right:0;background:#fff;color:#000;border:2px solid red;font:bold 14px sans-serif;padding:6px";document.body.appendChild(e)});await pg.screenshot({path:path.join(out,"maker-filed.png"),fullPage:true});
    console.log("PASS "+scenario+" maker submission with signed BFF, quote hash, version and step-up-bound body");
    await pg.goto(origin+"/admin/approvals?approval="+approval.id,{waitUntil:"domcontentloaded",timeout:60000});
    await pg.getByText("You made this request",{exact:false}).first().waitFor({timeout:20000});assert.equal(await pg.getByRole("button",{name:"Approve",exact:true}).count(),0);console.log("PASS maker cannot approve own request");
    await context.addCookies([{name:"__Host-sf_admin_session",value:checkerSession,url:origin,secure:true,httpOnly:true,sameSite:"Lax"},{name:"__Host-sf_admin_csrf",value:checkerCsrf,url:origin,secure:true,sameSite:"Lax"}]);await pg.goto(origin+"/admin/approvals?approval="+approval.id,{waitUntil:"domcontentloaded",timeout:60000});await pg.getByRole("region",{name:"Independent verification"}).waitFor({timeout:20000});assert.equal(await pg.getByRole("button",{name:"Approve",exact:true}).count(),0);assert.equal(await pg.getByRole("button",{name:"Review verification"}).count(),0);
  await context.addCookies([{name:"__Host-sf_admin_session",value:verifierSession,url:origin,secure:true,httpOnly:true,sameSite:"Lax"},{name:"__Host-sf_admin_csrf",value:verifierCsrf,url:origin,secure:true,sameSite:"Lax"}]);await pg.goto(origin+"/admin/approvals?approval="+approval.id,{waitUntil:"domcontentloaded",timeout:60000});const panel=pg.getByRole("region",{name:"Independent verification"});await panel.getByLabel("What did you independently check?").fill("Checked the synthetic supporting evidence.");await panel.getByRole("button",{name:"Review verification"}).click();await panel.getByRole("button",{name:"Authenticate and verify"}).click();await pg.locator('input[maxlength="6"],input[inputmode="numeric"]').last().fill("123456");const verified=pg.waitForResponse(r=>r.url().endsWith("/money-flow-verifications")&&r.request().method()==="POST");await pg.getByRole("button",{name:"Authorise and submit"}).click();assert.equal((await verified).status(),201);await panel.getByText("Verified by staff",{exact:false}).waitFor({timeout:20000});assert.equal(await pg.getByRole("button",{name:"Approve",exact:true}).count(),0);console.log("PASS independent verifier; checker denied before verification, verifier cannot approve");
  await context.addCookies([{name:"__Host-sf_admin_session",value:checkerSession,url:origin,secure:true,httpOnly:true,sameSite:"Lax"},{name:"__Host-sf_admin_csrf",value:checkerCsrf,url:origin,secure:true,sameSite:"Lax"}]);
    await pg.goto(origin+"/admin/approvals?approval="+approval.id,{waitUntil:"domcontentloaded",timeout:60000});
    await pg.getByRole("button",{name:"Approve",exact:true}).waitFor({timeout:20000});await pg.evaluate(()=>{const e=document.createElement("div");e.textContent="SYNTHETIC TEST — NO REAL FINANCIAL DATA";e.style.cssText="position:fixed;z-index:2147483647;top:0;right:0;background:#fff;color:#000;border:2px solid red;font:bold 14px sans-serif;padding:6px";document.body.appendChild(e)});await pg.screenshot({path:path.join(out,"checker-pending.png"),fullPage:true});await pg.getByRole("button",{name:"Approve",exact:true}).click({timeout:20000});await pg.locator("textarea").last().fill("Synthetic independent review complete");await pg.getByRole("button",{name:"Continue to re-authentication"}).click();
    await pg.locator('input[maxlength="6"],input[inputmode="numeric"]').last().fill("123456");const decision=pg.waitForResponse(r=>r.url().endsWith("/approve")&&r.request().method()==="POST");await pg.getByRole("button",{name:"Verify and continue"}).click();assert.equal((await decision).status(),200);assert.equal(decided,1);assert.equal(approval.status,"APPROVED");
    console.log("PASS independent checker approval with fresh step-up and different session");
    const refreshed=pg.waitForResponse(r=>r.url().endsWith("/investments/"+updatedInvestment.investmentId)&&r.request().method()==="GET");await pg.goto(origin+"/admin/investments?record="+updatedInvestment.investmentId,{waitUntil:"domcontentloaded",timeout:60000});const fetched=await refreshed;assert.equal(fetched.status(),200);const data=(await fetched.json()).data;const q=fixtures.find(f=>f.file===quoteFile).response.data.quote;assert.equal(data.version,q.investmentVersion+1);assert.equal(data.status,q.redemptionType==="FULL"?"REDEEMED":"BOOKED");assert.equal(data.outstandingPrincipalMinor,q.redemptionType==="FULL"?null:q.outstandingAfterMinor);console.log("PASS synthetic authoritative post-approval investment refetch");
   }
   const name=route.replaceAll("/","-");
   await pg.evaluate(()=>{const e=document.createElement("div");e.textContent="SYNTHETIC TEST — NO REAL FINANCIAL DATA";e.style.cssText="position:fixed;z-index:2147483647;top:0;right:0;background:#fff;color:#000;border:2px solid red;font: bold 14px sans-serif;padding:6px";document.body.appendChild(e)});
   await pg.screenshot({path:path.join(out,name+"-desktop.png"),fullPage:true,animations:"disabled"});
   await pg.setViewportSize({width:390,height:844});await pg.waitForTimeout(300);
   await pg.screenshot({path:path.join(out,name+"-mobile.png"),fullPage:true,animations:"disabled"});
   console.log("PASS staged fixture view",route);
  }
  assert.deepEqual(pageErrors,[]);assert.deepEqual(badResponses,[],"unexpected failed BFF responses");console.log("PASS isolated "+scenario+" maker/checker synthetic journey; other workflows not tested.");
 }finally{process.removeListener("SIGINT",onSignal);process.removeListener("SIGTERM",onSignal);await browser?.close();if(next&&next.exitCode===null){try{if(process.platform!=="win32")process.kill(-next.pid,"SIGTERM");else next.kill();}catch{}await Promise.race([new Promise(r=>next.once("exit",r)),new Promise(r=>setTimeout(r,3000))]);if(next.exitCode===null)try{if(process.platform!=="win32")process.kill(-next.pid,"SIGKILL");else next.kill("SIGKILL")}catch{}}proxy.close();upstream.close();fs.rmSync(temp,{recursive:true,force:true});}
}
process.env.A45_VIEW="investments";main().catch(e=>{console.error(e.stack||e.message);process.exitCode=1});
