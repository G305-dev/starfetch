/** Backend-recorded authority, never a role-name based grant.
 * M31 omits the two authorization fields; omission is standard/recovery only.
 * The caller must additionally check the signed viewer, permissions, version,
 * action-specific blockers, release gates and step-up.
 */
const row = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export type ApprovalAuthorization = "MAKER_CHECKER" | "SUPER_ADMIN_SINGLE_ACTOR" | "INDEPENDENT_AUTHORIZATION";
export function approvalAuthorization(value: unknown): ApprovalAuthorization | null {
  if (!row(value)) return null;
  const { decisionMode, authorizationMode, authorizationPolicy } = value;
  if (decisionMode === "SUPER_ADMIN_SINGLE_ACTOR") {
    if (authorizationMode !== "SUPER_ADMIN_SINGLE_ACTOR_V1" ||
        authorizationPolicy !== "SA-FULL-AUTHORITY-V1" || (value.emergency !== undefined && value.emergency !== false) ||
        (value.authorizer !== undefined && value.authorizer !== null) ||
        !row(value.maker) || value.maker.kind !== "STAFF" ||
        typeof value.maker.staffId !== "string" || !uuid.test(value.maker.staffId)) return null;
    if (value.status === "APPROVED" || value.status === "REJECTED") {
      if (!row(value.checker) || value.checker.kind !== "STAFF" || value.checker.staffId !== value.maker.staffId) return null;
    } else if (value.checker !== undefined && value.checker !== null) return null;
    return decisionMode;
  }
  if (decisionMode !== "MAKER_CHECKER" && decisionMode !== "INDEPENDENT_AUTHORIZATION") return null;
  if (authorizationMode !== undefined && authorizationMode !== "STANDARD_MAKER_CHECKER_V1") return null;
  if (authorizationPolicy !== undefined && authorizationPolicy !== null) return null;
  if ((authorizationMode === undefined) !== (authorizationPolicy === undefined)) return null;
  if (decisionMode === "MAKER_CHECKER" && row(value.maker) && row(value.checker) &&
      typeof value.maker.staffId === "string" && value.maker.staffId === value.checker.staffId) return null;
  return decisionMode;
}
export function isMakerDecisionMode(value: unknown): boolean {
  const mode = approvalAuthorization(value);
  return mode === "MAKER_CHECKER" || mode === "SUPER_ADMIN_SINGLE_ACTOR";
}
export function matchesDecisionActor(value: unknown, actor: string): boolean {
  if (!row(value) || !row(value.maker) || !uuid.test(actor) ||
      typeof value.maker.staffId !== "string" || !uuid.test(value.maker.staffId)) return false;
  if (row(value.target) && value.target.staffId === actor) return false;
  const mode = approvalAuthorization(value);
  return mode === "SUPER_ADMIN_SINGLE_ACTOR" ? value.maker.staffId === actor :
    mode === "MAKER_CHECKER" && value.maker.staffId !== actor;
}
export function matchesVerificationActor(value: unknown, actor: string): boolean {
  return matchesDecisionActor(value, actor);
}
export function matchesVerifier(value: unknown, checker: string, verifier: string): boolean {
  if (!matchesDecisionActor(value, checker) || !row(value) || !row(value.maker) || !uuid.test(verifier)) return false;
  if (row(value.target) && value.target.staffId === verifier) return false;
  return approvalAuthorization(value) === "SUPER_ADMIN_SINGLE_ACTOR" ?
    verifier === value.maker.staffId && verifier === checker :
    verifier !== value.maker.staffId && verifier !== checker;
}

/** Confirm a single-actor decision did not silently switch mode or target. */
export function singleActorDecisionConfirmed(receipt: unknown, previous: unknown, actor: string): boolean {
  if (!row(receipt) || !row(previous) || approvalAuthorization(receipt) !== "SUPER_ADMIN_SINGLE_ACTOR" ||
      approvalAuthorization(previous) !== "SUPER_ADMIN_SINGLE_ACTOR" ||
      !matchesDecisionActor(previous, actor) || !row(receipt.checker) || receipt.checker.staffId !== actor ||
      !row(receipt.target) || !row(previous.target)) return false;
  return receipt.id === previous.id && receipt.action === previous.action &&
    receipt.version === Number(previous.version) + 1 && receipt.etag === `"${receipt.version}"` &&
    receipt.target.type === previous.target.type && receipt.target.id === previous.target.id &&
    receipt.target.version === previous.target.version;
}
