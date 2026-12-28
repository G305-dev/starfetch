/**
 * Fail-closed placeholders, NOT implementations. These contract operations must not
 * fall through to legacy routes while the signed, validated handlers are unfinished.
 * This guard never signs or forwards and does not widen inspection's allowlist.
 */
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const routes: readonly { method: string; parts: readonly string[] }[] = [
  {method:"POST",parts:["finance","wht","remittance-batches"]},
  {method:"POST",parts:["finance","wht","remittance-batches",":id","change-requests"]},
];
export function isPendingOperationalRoute(method: string, segments: readonly string[]): boolean {
  return routes.some(route => route.method === method && route.parts.length === segments.length &&
    route.parts.every((part, i) => part === ":id" ? UUID.test(segments[i]) : part === segments[i]));
}
