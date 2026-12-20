/** Backend role detail: the latest version is the concurrency target, while the
 * effective definition (which may be older) supplies the permissions to edit. */
export type ResolvedRoleDetail = {
  roleKey: string;
  latestVersion: number;
  effectiveVersion: number | null;
  etag: string;
  definitions: Array<{ version: number; status: string; effective: boolean; permissions: string[] } & Record<string, unknown>>;
  effectivePermissions: string[];
  readAt: string;
};
export function resolveRoleDetail(input: unknown, expectedRole: string): ResolvedRoleDetail | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const d = input as Record<string, unknown>;
  const whole = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (d.roleKey !== expectedRole || !whole(d.latestVersion) || d.etag !== `"${d.latestVersion}"` ||
      !(d.effectiveVersion === null || (whole(d.effectiveVersion) && d.effectiveVersion > 0 && d.effectiveVersion <= d.latestVersion)) || !Array.isArray(d.definitions)) return null;
  const seen = new Set<number>();
  const definitions: ResolvedRoleDetail["definitions"] = [];
  for (const value of d.definitions) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const x = value as Record<string, unknown>;
    if (!whole(x.version) || x.version < 1 || x.version > d.latestVersion || seen.has(x.version) || typeof x.status !== "string" || !x.status || typeof x.effective !== "boolean" || !Array.isArray(x.permissions) ||
        !x.permissions.every(p => typeof p === "string" && p.length > 0 && p.trim() === p) || new Set(x.permissions).size !== x.permissions.length) return null;
    if (x.effective !== (x.version === d.effectiveVersion) || (x.effective && x.status !== "APPROVED")) return null;
    seen.add(x.version);
    definitions.push(x as ResolvedRoleDetail["definitions"][number]);
  }
  if ((d.latestVersion === 0 && definitions.length !== 0) || (d.latestVersion > 0 && !seen.has(d.latestVersion)) || (d.effectiveVersion !== null && !seen.has(d.effectiveVersion as number))) return null;
  const permissions = d.effectivePermissions;
  if (!Array.isArray(permissions) || !permissions.every(p => typeof p === "string" && p.length > 0 && p.trim() === p) || new Set(permissions).size !== permissions.length || permissions.some((p, i) => i > 0 && permissions[i - 1] > p)) return null;
  if (typeof d.readAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(d.readAt) || !Number.isFinite(Date.parse(d.readAt))) return null;
  const normalizedReadAt = d.readAt.replace(/(?:\.(\d+))?Z$/, (_, fraction: string | undefined) => "." + (fraction ?? "").padEnd(3, "0").slice(0, 3) + "Z");
  if (new Date(d.readAt).toISOString() !== normalizedReadAt) return null;
  const effective = definitions.find(x => x.effective);
  if (d.effectiveVersion === null && permissions.length !== 0) return null;
  if (effective && JSON.stringify([...effective.permissions].sort()) !== JSON.stringify(permissions)) return null;
  return {roleKey: expectedRole, latestVersion:d.latestVersion, effectiveVersion:d.effectiveVersion as number | null, etag:d.etag as string, definitions, effectivePermissions:[...permissions], readAt:d.readAt};
}

/** Only the explicit, unapproved initial record is eligible for first definition.
 * Never interpret its illustrative permissions as effective or as a preselected draft. */
export function isInitialRoleDefinition(role: ResolvedRoleDetail): boolean {
  const d = role.definitions[0];
  return role.effectiveVersion === null && role.effectivePermissions.length === 0 &&
    role.latestVersion === 1 && role.definitions.length === 1 && d.version === 1 &&
    d.status === "UNAPPROVED_BASELINE" && d.effective === false && d.effectiveAt === null && d.approval === null;
}
/** A fresh read detects a changed effective snapshot, even with an unchanged latest ETag.
 * This is not an atomic server-side conflict check. */
export function sameRoleSnapshot(a: ResolvedRoleDetail, b: ResolvedRoleDetail): boolean {
  const normalize = (r: ResolvedRoleDetail) => JSON.stringify({ roleKey:r.roleKey, latestVersion:r.latestVersion,
    effectiveVersion:r.effectiveVersion, etag:r.etag, effectivePermissions:r.effectivePermissions, initial:isInitialRoleDefinition(r),
    definitions:r.definitions.map(d=>({version:d.version,status:d.status,effective:d.effective,permissions:[...d.permissions].sort(),effectiveAt:d.effectiveAt ?? null})).sort((x,y)=>x.version-y.version) });
  return normalize(a) === normalize(b);
}
export function validateInitialCatalogue(value: unknown): value is {items: Array<{key:string;grantable:boolean}>} {
  if (!value || typeof value !== "object" || !Array.isArray((value as {items?:unknown}).items)) return false;
  const items = (value as {items:unknown[]}).items;
  if (!items.length) return false;
  const keys = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const {key,grantable}=item as {key?:unknown;grantable?:unknown};
    if (typeof key !== "string" || !/^[a-z0-9][a-z0-9.\-]*$/.test(key) || key.length > 128 || typeof grantable !== "boolean" || keys.has(key)) return false;
    keys.add(key);
  }
  return true;
}
/** Construct a complete proposed list and its review from one validated read. */
export function buildRoleChange(role: ResolvedRoleDetail, draft: readonly string[], reason: string) {
  const permissions = [...draft].sort();
  return {
    body: {permissions, reason:reason.trim(), expectedEffectiveVersion:role.effectiveVersion},
    added: permissions.filter(p => !role.effectivePermissions.includes(p)),
    removed: role.effectivePermissions.filter(p => !permissions.includes(p)),
  };
}
