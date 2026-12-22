/** Two contract-defined WHT writes, currently restricted to isolated synthetic development. */
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const WHT_PREPARE="a45ops.prepareWhtRemittanceBatch",WHT_CHANGE="a45ops.requestWhtRemittanceChange";
export function whtPath(id:string,params:Record<string,string|undefined>):string|null{
 if(id===WHT_PREPARE)return Object.keys(params).length===0?"/finance/wht/remittance-batches":null;
 if(id===WHT_CHANGE&&Object.keys(params).every(k=>k==="batchId")&&params.batchId&&UUID.test(params.batchId))return `/finance/wht/remittance-batches/${params.batchId.toLowerCase()}/change-requests`;
 return null;
}
export function matchWhtWrite(method:string,segments:readonly string[]):{id:string;params:{batchId?:string}}|null{
 if(method!=="POST")return null;
 if(segments.join("/")==="finance/wht/remittance-batches")return {id:WHT_PREPARE,params:{}};
 if(segments.length===5&&segments[0]==="finance"&&segments[1]==="wht"&&segments[2]==="remittance-batches"&&UUID.test(segments[3])&&segments[4]==="change-requests")return {id:WHT_CHANGE,params:{batchId:segments[3].toLowerCase()}};
 return null;
}
