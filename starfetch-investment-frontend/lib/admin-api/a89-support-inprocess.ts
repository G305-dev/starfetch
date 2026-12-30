/** Delivery-incapable synthetic service; only injected directly by tests, never by HTTP. */
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {readSigningMaterial} from './upstream';
type Row=Record<string,unknown>;
const instances=new WeakSet<Function>();
export function isA89SupportInProcess(f:unknown):f is typeof fetch{return typeof f==='function'&&instances.has(f)}
export function createA89SupportInProcess(seed:{session:Row;ticket:Row;reply:Row;expectedBody:string}):typeof fetch{
 if(process.env.NODE_ENV!=='development')throw Error('In-process transport requires development.');
 const session=structuredClone(seed.session),ticket=structuredClone(seed.ticket),reply=structuredClone(seed.reply),ledger=new Map<string,{body:string;reply:Row}>(),digest=(s:string)=>createHash('sha256').update(s).digest('hex');
 const transport=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(String(input)),h=new Headers(init?.headers),method=String(init?.method??'GET'),body=typeof init?.body==='string'?init.body:'',key=readSigningMaterial();const deny=(status:number,code:string)=>Response.json({error:{code,message:'Request refused.'}},{status});
  if(!key.ok||h.get('x-sf-admin-key-id')!==key.material.keyId||h.get('cookie')!=='__Host-sf_admin_session=synthetic')return deny(403,'FORBIDDEN');
  const opt=(k:string)=>h.has(k)?digest(h.get(k)!):'-',canonical=['SF-ADMIN-HMAC-V1',h.get('x-sf-admin-key-id'),method,u.pathname,u.search.slice(1),h.get('x-sf-admin-timestamp'),h.get('x-sf-admin-nonce'),digest(body),h.get('x-sf-admin-client-ip'),h.get('x-request-id'),h.get('x-sf-admin-activity'),digest('session:synthetic'),opt('x-csrf-token'),opt('x-sf-step-up'),opt('if-match'),opt('idempotency-key')].join('\n')+'\n';
  const expected=Buffer.from('v1='+createHmac('sha256',key.material.key).update(canonical).digest('hex')),actual=Buffer.from(h.get('x-sf-admin-signature')??'');if(expected.length!==actual.length||!timingSafeEqual(expected,actual))return deny(403,'FORBIDDEN');
  if(method==='GET'&&u.pathname.endsWith('/auth/session'))return Response.json({data:structuredClone(session)});
  if(method==='GET'&&u.pathname.endsWith(`/support/tickets/${ticket.id}`))return Response.json({data:structuredClone(ticket),meta:{}});
  if(method!=='POST'||!u.pathname.endsWith(`/support/tickets/${ticket.id}/responses`))return deny(404,'NOT_FOUND');
  const idem=h.get('idempotency-key');if(!idem||h.get('x-csrf-token')!=='csrf')return deny(403,'FORBIDDEN');const prior=ledger.get(idem);if(prior)return prior.body===body?Response.json({data:structuredClone(prior.reply),meta:{}},{status:201}):deny(422,'IDEMPOTENCY_KEY_REUSED');
  if(h.get('if-match')!==ticket.etag||body!==seed.expectedBody)return deny(409,'RESOURCE_VERSION_STALE');
  // Deliberately cannot schedule jobs, create outbox entries, send mail or access network.
  if(reply.notification!=='NOT_PRODUCED')return deny(503,'FEATURE_UNAVAILABLE');ledger.set(idem,{body,reply:structuredClone(reply)});return Response.json({data:structuredClone(reply),meta:{}},{status:201});
 }) as typeof fetch;instances.add(transport);return transport;
}
