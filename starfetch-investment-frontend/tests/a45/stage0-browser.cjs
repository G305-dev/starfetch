// 0.4.0 read-only synthetic visual harness. Real HTTPS proxy + frontend BFF + HMAC;
// replay David's synthetic examples only. No production or real backend allowed.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),http=require("node:http"),https=require("node:https"),crypto=require("node:crypto"),cp=require("node:child_process"),assert=require("node:assert/strict");
const {chromium}=require("playwright");
const fixtures=Object.entries(JSON.parse(fs.readFileSync("tests/a45/contract-040/ADMIN_A4_A5_RESPONSE_FIXTURES_0.4.0.json","utf8")).fixtures).map(([file,v])=>({file,...v}));
const host="admin.a45.test",loop="127.0.0.1";let origin,upstreamPort,proxyPort,nextPort;
const key=crypto.randomBytes(32),verify=crypto.randomBytes(32).toString("base64url"),session=crypto.randomUUID(),csrf=crypto.randomUUID();
const actor="00000000-0000-4000-8000-000000000999",permissions=["admin.dashboard.read","products.read","products.draft","products.approve","investments.read","investments.prepare","maturities.read","transactions.read","transactions.prepare","finance.read","finance.statement-import","finance.adjustment.request","finance.approve","accounts.read","investors.read","approvals.read"];
const hash=s=>crypto.createHash("sha256").update(s).digest("hex"),nonces=new Set(),seen=new Set();
const at=m=>new Date(Date.now()+m*60000).toISOString();
const result=(data,status=200)=>({status,response:{data,meta:{requestId:crypto.randomUUID()}}});
const failure=(code,status=404)=>({status,response:{error:{code,message:"Synthetic read unavailable",requestId:crypto.randomUUID()}}});
function route(req,raw){
 const u=new URL(req.url,origin),h=req.headers,H=k=>h["x-sf-admin-"+k],d=k=>h[k]?hash(h[k]):"-";
 const canonical=["SF-ADMIN-HMAC-V1",H("key-id"),req.method,u.pathname,u.search.slice(1),H("timestamp"),H("nonce"),hash(raw),H("client-ip"),h["x-request-id"],H("activity"),hash("session:"+session),d("x-csrf-token"),d("x-sf-step-up"),d("if-match"),d("idempotency-key")].join("\n")+"\n";
 const sig="v1="+crypto.createHmac("sha256",key).update(canonical).digest("hex");
 if(h.cookie!=="__Host-sf_admin_session="+session||!H("nonce")||nonces.has(H("nonce"))||H("signature")!==sig||H("content-sha256")!==hash(raw)){console.log("Synthetic HMAC rejection",u.pathname,{cookie:h.cookie==="__Host-sf_admin_session="+session,nonce:!!H("nonce"),reused:nonces.has(H("nonce")),signature:H("signature")===sig,body:H("content-sha256")===hash(raw)});return failure("NOT_FOUND");}
 nonces.add(H("nonce"));
 if(req.method!=="GET")return failure("FEATURE_UNAVAILABLE",503);
 const p=u.pathname.replace(/^\/api\/v1\/admin/,"");
 if(p==="/auth/session"){const idle=at(14);return result({staffId:actor,displayName:"SYNTHETIC TEST Reviewer",role:"STAFF",roles:["OPERATIONS"],permissions,mfaVerified:true,amr:["pwd","otp","mfa"],sessionExpiresAt:idle,idleExpiresAt:idle,absoluteExpiresAt:at(60),securityActionRequired:null,accountVersion:2});}
 if(p==="/governance/capabilities")return fixtures.find(f=>f.file==="getCapabilities.200.json");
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
   ["products","getProduct.200.json","productId","productReference"],["investments","getInvestment.200.json","investmentId","investmentReference"],["maturities","getMaturity.200.json","maturityId","investmentReference"],["transactions","getTransaction.200.json","transactionId","transactionReference"],["finance","getFinanceSummary.200.json",null,null],["finance/ledger","getJournal.200.json","journalId","journalReference"],["finance/statements","getStatement.200.json","statementId","statementReference"],["finance/reconciliation","getReconciliationItem.200.json","itemId","itemId"]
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
    await section.getByLabel("Quote type").selectOption("rollover");await section.locator("select").nth(1).selectOption("PRINCIPAL_PLUS_NET_INTEREST");
    const response=pg.waitForResponse(r=>r.url().includes("rollover-quote")&&r.request().method()==="GET");await section.getByRole("button",{name:"Request quote"}).click();
    const q=await response;assert.equal(q.status(),200);await section.getByText(/Quote hash:/).waitFor({timeout:20000});
    assert.equal(await section.getByRole("button",{name:"Review approval request"}).count(),0,"unverified action must remain unavailable");
    console.log("PASS synthetic rollover quote preview and blocked submission; no write or approval attempted");
   }
   const name=route.replaceAll("/","-");
   await pg.evaluate(()=>{const e=document.createElement("div");e.textContent="SYNTHETIC TEST — NO REAL FINANCIAL DATA";e.style.cssText="position:fixed;z-index:2147483647;top:0;right:0;background:#fff;color:#000;border:2px solid red;font: bold 14px sans-serif;padding:6px";document.body.appendChild(e)});
   await pg.screenshot({path:path.join(out,name+"-desktop.png"),fullPage:true,animations:"disabled"});
   await pg.setViewportSize({width:390,height:844});await pg.waitForTimeout(300);
   await pg.screenshot({path:path.join(out,name+"-mobile.png"),fullPage:true,animations:"disabled"});
   console.log("PASS staged fixture view",route);
  }
  assert.deepEqual(pageErrors,[]);assert.deepEqual(badResponses,[],"unexpected failed BFF responses");console.log("PASS selected desktop and mobile read views, actual local HTTPS and signed BFF; no mutations tested by visual harness.");
 }finally{process.removeListener("SIGINT",onSignal);process.removeListener("SIGTERM",onSignal);await browser?.close();if(next&&next.exitCode===null){try{if(process.platform!=="win32")process.kill(-next.pid,"SIGTERM");else next.kill();}catch{}await Promise.race([new Promise(r=>next.once("exit",r)),new Promise(r=>setTimeout(r,3000))]);if(next.exitCode===null)try{if(process.platform!=="win32")process.kill(-next.pid,"SIGKILL");else next.kill("SIGKILL")}catch{}}proxy.close();upstream.close();fs.rmSync(temp,{recursive:true,force:true});}
}
if(process.env.A45_VIEW){main().catch(e=>{console.error(e.message);process.exitCode=1});}
else{
 // Isolate each Next/Chromium run, limiting accumulated dev-server memory and
 // guaranteeing that an early failure does not silently skip the later views.
 const views=["products","investments","maturities","transactions","finance","finance/ledger","finance/statements","finance/reconciliation"];
 let failures=0;
 for(const view of views){console.log("=== SYNTHETIC VIEW",view,"===");const run=cp.spawnSync(process.execPath,[__filename],{env:{...process.env,A45_VIEW:view},stdio:"inherit",timeout:90000,killSignal:"SIGTERM"});if(run.status!==0){failures++;console.log("FAIL",view,run.status??run.signal??run.error?.message)}else console.log("PASS isolated",view)}
 console.log(`Synthetic browser read suite: ${views.length} executed, ${failures} failed. No submission or approval was tested.`);process.exitCode=failures?1:0;
}
