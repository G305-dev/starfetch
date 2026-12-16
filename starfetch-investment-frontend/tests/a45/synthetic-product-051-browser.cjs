// Isolated 0.4.0 product creation, draft edit and maker-checker approval; no external backend. Real HTTPS proxy + frontend BFF + HMAC;
// replay David's synthetic examples only. No production or real backend allowed.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),http=require("node:http"),https=require("node:https"),crypto=require("node:crypto"),cp=require("node:child_process"),assert=require("node:assert/strict");
const {chromium}=require("playwright");
const scenario="product";
const fixtures=Object.entries(JSON.parse(fs.readFileSync("tests/a45/contract-051/ADMIN_A4_A5_FIXTURES_0.5.1.json","utf8")).fixtures).map(([file,v])=>({file:file+".json",...v}));
const host="admin.a45.test",loop="127.0.0.1";let origin,upstreamPort,proxyPort,nextPort;
const key=crypto.randomBytes(32),verify=crypto.randomBytes(32).toString("base64url"),session=crypto.randomUUID(),csrf=crypto.randomUUID();
const actor="00000000-0000-4000-8000-000000000901",permissions=["admin.dashboard.read","products.read","products.draft","products.approve","investments.read","investments.prepare","investments.redemption.request","maturities.read","transactions.read","transactions.prepare","finance.read","finance.statement-import","finance.adjustment.request","finance.approve","accounts.read","investors.read","approvals.read"];
const hash=s=>crypto.createHash("sha256").update(s).digest("hex"),nonces=new Set(),seen=new Set();
let challenge,token,submitted=0,decided=0,approval,product=null,created=0,edited=0;const challengeId=crypto.randomUUID();
const checkerSession=crypto.randomUUID(),checkerCsrf=crypto.randomUUID(),checkerActor="00000000-0000-4000-8000-000000000902";
function approvalFor(isChecker){const a=structuredClone(approval),allowed=isChecker&&a.status==="PENDING";const binding=k=>({operation:"governance."+k,targetType:"admin_approval_request",targetId:a.id,targetVersion:a.version});a.viewer={canApprove:allowed,canReject:allowed,canCancel:!isChecker&&a.status==="PENDING",blockedReason:allowed?null:isChecker?"NOT_PENDING":"SELF_APPROVAL",stepUp:allowed?{approve:binding("approve"),reject:binding("reject")}:{}};return a;}
const at=m=>new Date(Date.now()+m*60000).toISOString();
const result=(data,status=200)=>({status,response:{data,meta:{requestId:crypto.randomUUID()}}});
const failure=(code,status=404)=>({status,response:{error:{code,message:"Synthetic read unavailable",requestId:crypto.randomUUID()}}});
function route(req,raw){
 const u=new URL(req.url,origin),h=req.headers,H=k=>h["x-sf-admin-"+k],d=k=>h[k]?hash(h[k]):"-";
 const sessionFor=(h.cookie||"").replace("__Host-sf_admin_session=","");const isChecker=sessionFor===checkerSession;const staff=isChecker?checkerActor:actor;
 const canonical=["SF-ADMIN-HMAC-V1",H("key-id"),req.method,u.pathname,u.search.slice(1),H("timestamp"),H("nonce"),hash(raw),H("client-ip"),h["x-request-id"],H("activity"),hash("session:"+sessionFor),d("x-csrf-token"),d("x-sf-step-up"),d("if-match"),d("idempotency-key")].join("\n")+"\n";
 const sig="v1="+crypto.createHmac("sha256",key).update(canonical).digest("hex");
 if(![session,checkerSession].includes(sessionFor)||!H("nonce")||nonces.has(H("nonce"))||H("signature")!==sig||H("content-sha256")!==hash(raw)){console.log("Synthetic HMAC rejection",u.pathname,{cookie:[session,checkerSession].includes(sessionFor),nonce:!!H("nonce"),reused:nonces.has(H("nonce")),signature:H("signature")===sig,body:H("content-sha256")===hash(raw)});return failure("NOT_FOUND");}
 nonces.add(H("nonce"));
 const p=u.pathname.replace(/^\/api\/v1\/admin/,"");
 if(req.method!=="GET"){
  const body=JSON.parse(raw);
  if(p==="/governance/step-up"){challenge={...body,staff};return result({challengeId,challengeExpiresAt:at(4),methods:["TOTP"]});}
  if(p==="/auth/step-up/verify"&&body.challengeId===challengeId&&body.code==="123456"&&challenge?.staff===staff){token=crypto.randomUUID();return result({stepUpToken:token,expiresAt:at(3)});}
  if(p==="/products"&&req.method==="POST"){
   assert.equal(staff,actor);assert.ok(h["idempotency-key"]);assert.equal(body.terms.earlyRedemptionAllowed,true);assert.equal(body.terms.partialRedemptionAllowed,true);assert.equal(body.terms.earlyRedemptionPenaltyBps,3000);assert.deepEqual(body.terms.rolloverOptions,["PRINCIPAL_ONLY","PRINCIPAL_PLUS_NET_INTEREST"]);assert.equal(body.terms.withholdingTaxPolicyCode,"WHT_10PCT_V1");
   const f=structuredClone(fixtures.find(x=>x.file==="createProduct.201.json"));product=f.response.data;assert.equal(body.name,product.name);Object.assign(product.terms.draft,body.terms);Object.assign(product.terms.versions[0],body.terms);created++;return f;
  }
  if(product&&p==="/products/"+product.productId+"/draft"&&req.method==="PATCH"){
   assert.equal(staff,actor);assert.equal(h["if-match"],'"1"');assert.ok(h["idempotency-key"]);assert.equal(body.name,"Synthetic 182-day Fixed Note (rev)");assert.equal(body.terms.earlyRedemptionAllowed,true);assert.equal(body.terms.partialRedemptionAllowed,true);assert.equal(body.terms.earlyRedemptionPenaltyBps,3000);assert.equal(body.terms.withholdingTaxPolicyCode,"WHT_10PCT_V1");assert.deepEqual(body.terms.rolloverOptions,["PRINCIPAL_ONLY","PRINCIPAL_PLUS_NET_INTEREST"]);
   const f=structuredClone(fixtures.find(x=>x.file==="updateProductDraft.200.json"));product=f.response.data;Object.assign(product.terms.draft,body.terms);Object.assign(product.terms.versions[0],body.terms);edited++;return f;
  }
  if(product&&p==="/products/"+product.productId+"/change-requests"){
   assert.equal(staff,actor);assert.equal(h["if-match"],'"2"');assert.ok(h["idempotency-key"]);assert.equal(h["x-sf-step-up"],token);assert.equal(challenge.payloadHash,hash(raw));assert.equal(challenge.targetVersion,2);assert.equal(challenge.operation,"governance.request.PRODUCT_APPROVE");assert.equal(body.action,"PRODUCT_APPROVE");assert.equal(body.productTermVersionId,product.terms.draft.productTermVersionId);token=null;submitted++;
   const f=structuredClone(fixtures.find(x=>x.file==="requestProductChange.202.json"));f.response.data.reason=body.reason;f.response.data.createdAt=at(0);f.response.data.expiresAt=at(60);f.response.data.target.version=2;f.response.data.details.productName=product.name;approval=structuredClone(f.response.data);return f;
  }
  if(approval&&p==="/approvals/"+approval.id+"/approve"){
   assert.equal(staff,checkerActor);assert.notEqual(staff,approval.maker.staffId);assert.equal(h["if-match"],'"1"');assert.ok(h["idempotency-key"]);assert.equal(h["x-sf-step-up"],token);assert.equal(challenge.payloadHash,hash(raw));assert.equal(challenge.operation,"governance.approve");assert.equal(challenge.targetId,approval.id);token=null;
   Object.assign(approval,{status:"APPROVED",version:2,etag:'"2"',checker:{kind:"STAFF",staffId:checkerActor,displayName:"Synthetic Checker"},decisionReason:body.reason,decidedAt:at(0),executedAt:at(0)});decided++;
   const approved={...product.terms.draft,status:"APPROVED",approvedAt:at(0),approvedByStaffId:checkerActor,approvalRequestId:approval.id};product.terms={...product.terms,draft:null,latestApproved:approved,versions:[approved]};product.status="APPROVED";product.version=3;product.etag='"3"';product.availableActions.EDIT_DRAFT={state:"UNAVAILABLE",requiredPermission:"products.draft",blockers:[]};product.availableActions.PRODUCT_APPROVE={state:"UNAVAILABLE",requiredPermission:"products.draft",blockers:[]};for(const b of Object.values(product.stepUp))b.targetVersion=3;
   return result(approvalFor(true));
  }
  return failure("FEATURE_UNAVAILABLE",503);
 }
 if(p==="/auth/session"){const idle=at(14);return result({staffId:staff,displayName:"SYNTHETIC TEST Reviewer",role:"STAFF",roles:["OPERATIONS"],permissions:isChecker?[...permissions,"investments.redemption.approve"]:permissions,mfaVerified:true,amr:["pwd","otp","mfa"],sessionExpiresAt:idle,idleExpiresAt:idle,absoluteExpiresAt:at(60),securityActionRequired:null,accountVersion:2});}
 if(p==="/governance/capabilities"){
  const f=structuredClone(fixtures.find(x=>x.file==="getCapabilities.200.json"));f.response.data.actions.PRODUCT_APPROVE={request:!isChecker,decide:isChecker,makerPermission:"products.draft",checkerPermission:"products.approve",feature:"ENABLED"};if(isChecker){f.response.data.viewer.staffId=checkerActor;f.response.data.permissions.push("products.approve");}return f;
 }
 if(approval&&p==="/approvals")return result({items:[approvalFor(isChecker)],page:1,pageSize:25,total:1});
 if(approval&&p==="/approvals/"+approval.id)return result(approvalFor(isChecker));
 if(product&&p==="/products/"+product.productId)return result(product);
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
  const fixture=fixtures.find(f=>f.file==="createProduct.201.json"), pid=fixture.response.data.productId;
  await pg.goto(origin+"/admin/products",{waitUntil:"domcontentloaded",timeout:60000});
  await pg.getByRole("button",{name:"Create product draft"}).click({timeout:20000});
  const form=pg.locator("form").filter({has:pg.locator('input[name="name"]')});
  await form.locator('[name="name"]').fill("Synthetic 182-day Fixed Note");await form.locator('[name="solutionCode"]').selectOption("FIXED_NOTE");await form.locator('[name="termsReference"]').fill("SYNTH-TERMSHEET-001");await form.locator('[name="calculationPolicyCode"]').selectOption("SYNTHETIC_SIMPLE_ACT365_FLOOR");await form.locator('[name="minAmountMinor"]').fill("100000");await form.locator('[name="maxAmountMinor"]').fill("50000000");await form.locator('[name="annualRateBps"]').fill("1250");await form.locator('[name="tenorDays"]').fill("182");await form.locator('[name="eligibility"][value="INDIVIDUAL"]').check();await form.locator('[name="eligibility"][value="CORPORATE"]').check();await form.locator('[name="effectiveFrom"]').fill("2026-12-01");
  await form.locator('[name="interestPaymentFrequency"]').selectOption("AT_MATURITY");await form.locator('[name="earlyRedemptionAllowed"]').selectOption("true");await form.locator('[name="partialRedemptionAllowed"]').selectOption("true");await form.locator('[name="earlyRedemptionPenaltyBps"]').fill("3000");await form.locator('[name="minRedemptionMinor"]').fill("10000");await form.locator('[name="minRemainingPrincipalMinor"]').fill("100000");await form.locator('[name="rolloverOptions"][value="PRINCIPAL_ONLY"]').check();await form.locator('[name="rolloverOptions"][value="PRINCIPAL_PLUS_NET_INTEREST"]').check();await form.locator('[name="withholdingTaxPolicyCode"]').selectOption("WHT_10PCT_V1");
  await form.getByRole("button",{name:"Review request"}).click();const create=pg.waitForResponse(r=>r.url().endsWith("/products")&&r.request().method()==="POST");await pg.getByRole("button",{name:"Confirm draft"}).click();assert.equal((await create).status(),201);assert.equal(created,1);await pg.getByText("Draft saved.",{exact:false}).waitFor();console.log("PASS product creation with configured 0.4.0 term policies");
  await pg.goto(origin+"/admin/products?record="+pid,{waitUntil:"domcontentloaded",timeout:60000});await pg.getByRole("button",{name:"Edit product draft"}).click({timeout:20000});const edit=pg.locator("form").filter({has:pg.locator('input[name="name"]')});await edit.locator('[name="name"]').fill("Synthetic 182-day Fixed Note (rev)");await edit.getByRole("button",{name:"Review request"}).click();const patch=pg.waitForResponse(r=>r.url().endsWith("/draft")&&r.request().method()==="PATCH");await pg.getByRole("button",{name:"Confirm draft"}).click();assert.equal((await patch).status(),200);assert.equal(edited,1);await pg.getByText("Draft saved.",{exact:false}).waitFor();console.log("PASS draft PATCH retains 0.4.0 policy fields and sends version/idempotency");
  await pg.goto(origin+"/admin/products?record="+pid,{waitUntil:"domcontentloaded",timeout:60000});await pg.getByRole("button",{name:"Request approval of terms"}).click({timeout:20000});await pg.locator('select[name="productTermVersionId"]').selectOption(product.terms.draft.productTermVersionId);await pg.locator('input[name="reason"]').fill("Synthetic terms reviewed for approval");await pg.getByRole("button",{name:"Review request"}).click();await pg.getByRole("button",{name:"Verify and submit"}).click();await pg.locator('input[maxlength="6"],input[inputmode="numeric"]').last().fill("123456");const filed=pg.waitForResponse(r=>r.url().includes("change-requests")&&r.request().method()==="POST");await pg.getByRole("button",{name:"Authorise and submit"}).click();assert.equal((await filed).status(),202);assert.equal(submitted,1);console.log("PASS product approval request with fresh body-bound step-up");
  await pg.goto(origin+"/admin/approvals?approval="+approval.id,{waitUntil:"domcontentloaded",timeout:60000});await pg.getByText("You made this request",{exact:false}).first().waitFor({timeout:20000});assert.equal(await pg.getByRole("button",{name:"Approve",exact:true}).count(),0);
  await context.addCookies([{name:"__Host-sf_admin_session",value:checkerSession,url:origin,secure:true,httpOnly:true,sameSite:"Lax"},{name:"__Host-sf_admin_csrf",value:checkerCsrf,url:origin,secure:true,sameSite:"Lax"}]);await pg.goto(origin+"/admin/approvals?approval="+approval.id,{waitUntil:"domcontentloaded",timeout:60000});await pg.getByRole("button",{name:"Approve",exact:true}).click({timeout:20000});await pg.locator("textarea").last().fill("Synthetic independent review complete");await pg.getByRole("button",{name:"Continue to re-authentication"}).click();await pg.locator('input[maxlength="6"],input[inputmode="numeric"]').last().fill("123456");const decision=pg.waitForResponse(r=>r.url().endsWith("/approve")&&r.request().method()==="POST");await pg.getByRole("button",{name:"Verify and continue"}).click();assert.equal((await decision).status(),200);assert.equal(decided,1);console.log("PASS independent checker approves product terms");
  const refreshed=pg.waitForResponse(r=>r.url().endsWith("/products/"+pid)&&r.request().method()==="GET");await pg.goto(origin+"/admin/products?record="+pid,{waitUntil:"domcontentloaded",timeout:60000});const res=await refreshed;assert.equal(res.status(),200);const productAfter=(await res.json()).data;assert.equal(productAfter.status,"APPROVED");assert.equal(productAfter.terms.draft,null);assert.equal(productAfter.terms.latestApproved.status,"APPROVED");assert.equal(productAfter.terms.latestApproved.earlyRedemptionPenaltyBps,3000);assert.equal(productAfter.terms.latestApproved.rolloverOptions.length,2);assert.equal(productAfter.terms.latestApproved.withholdingTaxPolicyCode,"WHT_10PCT_V1");console.log("PASS approved term refetch preserves configured policy and no draft remains");
  await pg.evaluate(()=>{const e=document.createElement("div");e.textContent="SYNTHETIC TEST — NO REAL FINANCIAL DATA";e.style.cssText="position:fixed;z-index:2147483647;top:0;right:0;background:#fff;color:#000;border:2px solid red;font:bold 14px sans-serif;padding:6px";document.body.appendChild(e)});await pg.screenshot({path:path.join(out,"product-approved-desktop.png"),fullPage:true});await pg.setViewportSize({width:390,height:844});await pg.screenshot({path:path.join(out,"product-approved-mobile.png"),fullPage:true});

  assert.deepEqual(pageErrors,[]);assert.deepEqual(badResponses,[],"unexpected failed BFF responses");console.log("PASS isolated "+scenario+" maker/checker synthetic journey; other workflows not tested.");
 }finally{process.removeListener("SIGINT",onSignal);process.removeListener("SIGTERM",onSignal);await browser?.close();if(next&&next.exitCode===null){try{if(process.platform!=="win32")process.kill(-next.pid,"SIGTERM");else next.kill();}catch{}await Promise.race([new Promise(r=>next.once("exit",r)),new Promise(r=>setTimeout(r,3000))]);if(next.exitCode===null)try{if(process.platform!=="win32")process.kill(-next.pid,"SIGKILL");else next.kill("SIGKILL")}catch{}}proxy.close();upstream.close();fs.rmSync(temp,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e.stack||e.message);process.exitCode=1});
