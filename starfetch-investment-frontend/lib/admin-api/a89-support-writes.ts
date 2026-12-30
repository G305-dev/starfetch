/** Closed, non-delivery support writes. Response writes intentionally excluded. */
export const SUPPORT_WRITES = {
  responses: { id: 'a89.support.responses', permission: 'support.respond', action: 'respond', schema: 'SupportResponseBody', response: 'SupportResponseResult', status: 201, match: true },
  assign: { id: 'a89.support.assign', permission: 'support.assign', action: 'assign', schema: 'SupportAssignBody', response: 'SupportTicketDetail', status: 200, match: true },
  escalate: { id: 'a89.support.escalate', permission: 'support.escalate', action: 'escalate', schema: 'SupportEscalateBody', response: 'SupportTicketDetail', status: 200, match: true },
  'internal-notes': { id: 'a89.support.internal-notes', permission: 'support.internal-notes.write', action: 'addInternalNote', schema: 'SupportNoteBody', response: 'SupportInternalNote', status: 201, match: false },
} as const;
type Key = keyof typeof SUPPORT_WRITES;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function supportWriteMatch(method: string, segments: readonly string[]) {
 if (method !== 'POST' || segments.length !== 5 || segments[0] !== 'a89' || segments[1] !== 'support' || segments[2] !== 'tickets' || !uuid.test(segments[3]) || !Object.hasOwn(SUPPORT_WRITES, segments[4])) return null;
 const key = segments[4] as Key;
 return {op: SUPPORT_WRITES[key], id: segments[3].toLowerCase(), key};
}
export function supportWritePath(id: string, params: Record<string,string|undefined>): string|null {
 const found = Object.entries(SUPPORT_WRITES).find(([,op])=>op.id===id);
 if (!found || Object.keys(params).length !== 1 || !params.ticketId || !uuid.test(params.ticketId)) return null;
 return `/support/tickets/${params.ticketId.toLowerCase()}/${found[0]}`;
}
