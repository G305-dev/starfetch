import { A45_OPERATIONS, A45_UUID, type A45PathParam } from "./operations-a45";
export { A45_UUID as A45_PARAM_RE } from "./operations-a45";
export const A45_SEGMENT_RE = /^[A-Za-z0-9_-]{1,80}$/;

export type A45RouteMatch =
  | { ok: true; operation: string; path: Partial<Record<A45PathParam, string>>; gate: "A4" | "A5" }
  | { ok: false; reason: "unknown" | "malformed" };

const routes = A45_OPERATIONS.map((op) => ({ op, parts: op.path.slice(1).split("/") }));
function match(segments: readonly string[], method: string, gate: "A4" | "A5"): A45RouteMatch {
  if (segments.some((s) => !A45_SEGMENT_RE.test(s))) return { ok: false, reason: "malformed" };
  for (const { op, parts } of routes) {
    if (op.gate !== gate || op.method !== method || parts.length !== segments.length) continue;
    const path: Partial<Record<A45PathParam, string>> = {};
    if (
      parts.every((part, i) => {
        if (!part.startsWith("{")) return part === segments[i];
        const name = part.slice(1, -1) as A45PathParam;
        if (!op.params.includes(name) || !A45_UUID.test(segments[i])) return false;
        path[name] = segments[i];
        return true;
      })
    )
      return { ok: true, operation: op.id, path, gate };
  }
  return { ok: false, reason: "unknown" };
}
export function matchA4Route(segments: readonly string[], method = "GET") {
  return match(segments, method, "A4");
}
export function matchA5Route(segments: readonly string[], method = "GET") {
  return match(segments, method, "A5");
}
export function A45_ROUTE_EXAMPLES() {
  return routes.map(({ op, parts }) => ({
    operation: op.id,
    method: op.method,
    gate: op.gate,
    segments: parts.map((p) => (p.startsWith("{") ? "01234567-89ab-4def-8123-456789abcdef" : p)),
  }));
}
