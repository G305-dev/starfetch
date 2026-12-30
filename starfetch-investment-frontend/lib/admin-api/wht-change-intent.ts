/** Per-batch uncertainty lock; only a random seed and fingerprint reach sessionStorage. */
import {A45_UUID} from "./operations-a45";
type Store=Pick<Storage,"getItem"|"setItem"|"removeItem">;
async function digest(s:string){const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"")}
async function slot(actor:string,id:string){if(!A45_UUID.test(actor)||!A45_UUID.test(id))throw new Error("Invalid identity");return "sf.a45.wht.change."+await digest(JSON.stringify([actor,id]))}
export async function pendingWhtChange(actor:string,id:string,store:Store){return store.getItem(await slot(actor,id))!==null}
export async function reserveWhtChange(actor:string,id:string,body:string,store:Store,random:()=>string){
 const key=await slot(actor,id);if(store.getItem(key)!==null)return null;const seed=random();if(!/^[A-Za-z0-9_-]{43}$/.test(seed))throw new Error("Invalid random seed");
 const mark=seed+"."+await digest(JSON.stringify(["wht-change",seed,actor,id,body]));const idempotencyKey=await digest(JSON.stringify(["wht-change-key",seed,actor,id,body]));
 if(store.getItem(key)!==null)throw new Error("Another request is in progress");store.setItem(key,mark);if(store.getItem(key)!==mark)throw new Error("Could not reserve request");
 return {idempotencyKey,release(){try{if(store.getItem(key)===mark)store.removeItem(key)}catch{/* fail closed */}}};
}
