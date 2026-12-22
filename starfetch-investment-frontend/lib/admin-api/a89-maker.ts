/** Four closed A8/A9 maker paths; no generic proxy. */
export type A89MakerKind='document'|'report'|'audit'|'settings';
const document=/^(?:ind|ver|corp)_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function matchA89Maker(method:string,s:readonly string[]):{kind:A89MakerKind;documentId?:string}|null{
 if(method!=='POST'||s[0]!=='a89')return null;
 if(s.length===4&&s[1]==='documents'&&document.test(s[2])&&s[3]==='download-requests')return {kind:'document',documentId:s[2]};
 if(s.length===3&&s[1]==='reports'&&s[2]==='exports')return {kind:'report'};
 if(s.length===3&&s[1]==='audit-logs'&&s[2]==='exports')return {kind:'audit'};
 if(s.length===3&&s[1]==='settings'&&s[2]==='change-requests')return {kind:'settings'};return null;
}
export function a89MakerPath(id:string,p:Record<string,string|undefined>):string|null{
 if(id==='a89.maker.document')return Object.keys(p).length===1&&p.documentId&&document.test(p.documentId)?`/documents/${p.documentId}/download-requests`:null;
 if(Object.keys(p).length)return null;
 return id==='a89.maker.report'?'/reports/exports':id==='a89.maker.audit'?'/audit-logs/exports':id==='a89.maker.settings'?'/settings/change-requests':null;
}
