/** Closed signed document URL issuance operations. */
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i,document=/^(?:ind|ver|corp)_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function documentUrlMatch(method:string,s:readonly string[]):{id:string;grant?:string}|null{
 if(method!=='POST'||s[0]!=='a89'||s[1]!=='documents'||!document.test(s[2]??''))return null;
 if(s.length===4&&s[3]==='view')return {id:s[2]};
 if(s.length===6&&s[3]==='download-grants'&&uuid.test(s[4])&&s[5]==='redeem')return {id:s[2],grant:s[4].toLowerCase()};return null;
}
export function documentUrlPath(op:string,p:Record<string,string|undefined>):string|null{
 if(!p.documentId||!document.test(p.documentId))return null;
 if(op==='a89.document.view'&&Object.keys(p).length===1)return `/documents/${p.documentId}/view`;
 if(op==='a89.document.redeem'&&Object.keys(p).length===2&&p.grantId&&uuid.test(p.grantId))return `/documents/${p.documentId}/download-grants/${p.grantId.toLowerCase()}/redeem`;
 return null;
}
