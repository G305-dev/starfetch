/** Per-tab, actor-scoped WHT draft reservation: stores only a random seed and keyed fingerprint. */
import {A45_UUID} from "./operations-a45";
type Store=Pick<Storage,"getItem"|"setItem"|"removeItem">;
async function digest(s:string){const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"")}
async function slot(actor:string){if(!A45_UUID.test(actor))throw new Error("Invalid staff identity");return "sf.a45.wht.prepare."+await digest(actor)}
export async function pendingWhtPrepare(actor:string,store:Store){return store.getItem(await slot(actor))!==null}
export async function reserveWhtPrepare(actor:string,bodyText:string,store:Store,random:()=>string){
 const key=await slot(actor),previous=store.getItem(key);if(previous!==null)return null;
 const seed=random();if(!/^[A-Za-z0-9_-]{43}$/.test(seed))throw new Error("Invalid random seed");
 const fingerprint=await digest(JSON.stringify(["wht-prepare",seed,actor,bodyText]));
 const idem=await digest(JSON.stringify(["wht-prepare-key",seed,actor,bodyText]));
 if(store.getItem(key)!==null)throw new Error("Another request is in progress");
 const mark=seed+"."+fingerprint;store.setItem(key,mark);if(store.getItem(key)!==mark)throw new Error("Could not reserve request");
 return {idempotencyKey:idem,release(){try{if(store.getItem(key)===mark)store.removeItem(key)}catch{/* fail closed */}}};
}
