/** The sole self-service staff inbox mutation; no staff directory permission required. */
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const A7_STAFF_MARK_READ="a7.markStaffInboxRead";
export function a7StaffMarkReadPath(params:Record<string,string|undefined>):string|null{
 if(Object.keys(params).some(k=>k!=="messageId")||!params.messageId||!UUID.test(params.messageId))return null;
 return `/notifications/inbox/${params.messageId.toLowerCase()}/read`;
}
export function matchA7StaffMarkRead(method:string,segments:readonly string[]):{messageId:string}|null{
 return method==="POST"&&segments.length===4&&segments[0]==="notifications"&&segments[1]==="inbox"&&UUID.test(segments[2])&&segments[3]==="read"?{messageId:segments[2].toLowerCase()}:null;
}
