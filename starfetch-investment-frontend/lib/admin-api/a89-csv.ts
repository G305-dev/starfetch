/** Strict retrieval-only operation table. Never accepts arbitrary upstream paths. */
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export type CsvKind='reports'|'audit-logs';
export function csvMatch(method:string,s:readonly string[]):{kind:CsvKind;id:string}|null{
 if(method!=='POST'||s.length!==5||s[0]!=='a89'||(s[1]!=='reports'&&s[1]!=='audit-logs')||s[2]!=='exports'||!uuid.test(s[3])||s[4]!=='retrievals')return null;
 return {kind:s[1],id:s[3].toLowerCase()};
}
export function csvPath(op:string,p:Record<string,string|undefined>):string|null{
 if(!['a89.csv.reports','a89.csv.audit-logs'].includes(op)||Object.keys(p).length!==1||!p.exportId||!uuid.test(p.exportId))return null;
 return `/${op.endsWith('reports')?'reports':'audit-logs'}/exports/${p.exportId.toLowerCase()}/retrievals`;
}
