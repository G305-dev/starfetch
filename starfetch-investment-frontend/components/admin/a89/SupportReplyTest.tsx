"use client";
/** Test-only reply form. The ordinary HTTP BFF refuses this operation. */
import {useEffect,useRef,useState} from 'react';
import {useViewerActor,useViewerPermissions} from '@/components/admin/live/ViewerPermissions';
import {newIdempotencyKey,send} from '@/lib/admin-api/a2-client';
type Row=Record<string,unknown>;
const row=(x:unknown):x is Row=>!!x&&typeof x==='object'&&!Array.isArray(x);
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function SupportReplyTest({ticket,data,refresh}:{ticket:string;data:Row;refresh:()=>void}){
 const actor=useViewerActor(),permissions=useViewerPermissions(),[body,setBody]=useState(''),[status,setStatus]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[locked,setLocked]=useState(true),inFlight=useRef(false);
 const actions=row(data.availableActions)?data.availableActions:{},a=actions.respond;
 const allowed=uuid.test(actor)&&uuid.test(ticket)&&data.id===ticket&&permissions.includes('support.respond')&&row(a)&&a.state==='AVAILABLE'&&a.requiredPermission==='support.respond'&&Array.isArray(a.blockers)&&a.blockers.length===0&&Number.isSafeInteger(data.version)&&typeof data.version==='number'&&data.version>=0&&data.etag===`"${data.version}"`;
 const lockKey=`a89.reply.uncertain.${actor}.${ticket}`;
 useEffect(()=>{try{setLocked(sessionStorage.getItem(lockKey)!==null)}catch{setLocked(true)}},[lockKey]);
 async function submit(e:React.FormEvent){e.preventDefault();if(inFlight.current||!allowed||locked||!body.trim()||body.length>4000)return;try{if(sessionStorage.getItem(lockKey)!==null){setLocked(true);return}}catch{setLocked(true);return}inFlight.current=true;setBusy(true);setNotice('');
  // Persist only an uncertainty marker, never the reply, session or token. Failure to
  // persist it blocks the write. No new intent can be issued after a lost response.
  try{sessionStorage.setItem(lockKey,'pending');if(sessionStorage.getItem(lockKey)!=='pending')throw Error();setLocked(true)}catch{inFlight.current=false;setBusy(false);setNotice('Safe outcome tracking is unavailable; no reply was sent.');return}
  const submitted=body,version=data.version as number,request=JSON.stringify(status?{body:submitted,status}:{body:submitted});
  try{const result=await send<unknown>({method:'POST',path:`/a89/support/tickets/${ticket}/responses`,bodyText:request,ifMatch:data.etag as string,idempotencyKey:newIdempotencyKey()});const r=result.data;
   if(result.status!==201||!row(r)||r.notification!=='NOT_PRODUCED'||!row(r.message)||r.message.authorKind!=='STAFF'||r.message.authorStaffId!==actor||r.message.body!==submitted||!row(r.ticket)||r.ticket.id!==ticket||r.ticket.version!==version+1||r.ticket.etag!==`"${version+1}"`||(status&&r.ticket.status!==status))throw Error();
   sessionStorage.removeItem(lockKey);setLocked(false);setBody('');setNotice('Synthetic reply recorded; no notification was produced.');refresh();
  }catch{setNotice('Reply outcome not confirmed. No retry is offered; inspect the ticket and resolve the uncertainty.');}finally{inFlight.current=false;setBusy(false)}
 }
 if(!allowed&&!locked)return null;
 return <div className="space-y-2 border-t pt-3"><p className="text-xs">Delivery-disabled synthetic reply test only. The normal HTTP gateway denies replies; this control cannot send a notification.</p>{locked&&<p role="alert">A reply outcome is unresolved. Inspect the ticket; further replies are locked for this session.</p>}{allowed&&!locked&&<form onSubmit={submit} className="space-y-2"><label className="block">Synthetic reply <textarea aria-label="Synthetic reply" value={body} onChange={e=>setBody(e.target.value)} maxLength={4000} required className="block w-full rounded border p-2"/></label><label>Ticket status <select aria-label="Reply status" value={status} onChange={e=>setStatus(e.target.value)}><option value="">Leave unchanged</option><option value="AWAITING_INVESTOR">Awaiting investor</option><option value="RESOLVED">Resolved</option></select></label><button type="submit" disabled={busy||!body.trim()} className="rounded border px-3 py-2">Submit synthetic reply</button></form>}{notice&&<p role="status">{notice}</p>}</div>;
}
