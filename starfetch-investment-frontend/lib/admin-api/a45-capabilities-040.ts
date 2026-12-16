/** Fail-closed decoder for the 0.4.0 capability envelope.
 * This is not yet wired to collection buttons; A2's existing decoder is unchanged.
 */
import { validResponseSchema051 as validResponseSchema040, validCapabilitiesData051 as validCapabilitiesData040 } from "./a45-contract-051-validate";
import { object45 } from "./a45-stage0-validate";
export type DirectAction040 = "PRODUCT_DRAFT_CREATE" | "INVESTMENT_PREPARE" | "TRANSACTION_PREPARE" | "STATEMENT_IMPORT";
export type DirectDecision040 =
  | { state: "UNKNOWN"; allowed: false; reason: string }
  | { state: "AVAILABLE" | "DENIED" | "UNAVAILABLE"; allowed: boolean; requiredPermission: string;
      blockers: string[]; completionAvailable: boolean; completionDependsOn: string | null };
const featureFor: Record<DirectAction040, string> = {
  PRODUCT_DRAFT_CREATE: "PRODUCTS_INVESTMENTS", INVESTMENT_PREPARE: "PRODUCTS_INVESTMENTS",
  TRANSACTION_PREPARE: "FINANCIAL_LEDGER", STATEMENT_IMPORT: "FINANCIAL_LEDGER",
};
const unknown = (reason: string): DirectDecision040 => ({state:"UNKNOWN", allowed:false, reason});
export function directDecision040(envelope: unknown, expectedViewerId: string, action: DirectAction040): DirectDecision040 {
  if (!validResponseSchema040("getCapabilities",200,envelope) || !object45(envelope)) return unknown("Capabilities are unavailable or malformed.");
  return directDecisionData040(envelope.data, expectedViewerId, action);
}
export function directDecisionData040(data: unknown, expectedViewerId: string, action: DirectAction040): DirectDecision040 {
  if (!Object.hasOwn(featureFor, action) || !expectedViewerId || !validCapabilitiesData040(data) || !object45(data)) return unknown("Capabilities are unavailable or malformed.");
  const d=data;
  if (!object45(d.viewer) || d.viewer.staffId!==expectedViewerId || !object45(d.directActions) || !object45(d.features)) return unknown("Capabilities do not belong to this viewer.");
  const raw=d.directActions[action];
  if (!object45(raw) || raw.feature!==featureFor[action] || !object45(d.features[featureFor[action]])) return unknown("Action authority is missing or inconsistent.");
  const feature=d.features[featureFor[action]] as Record<string,unknown>;
  if (raw.featureState!==feature.state || raw.available!==(raw.state==="AVAILABLE")) return unknown("Action availability is inconsistent.");
  if (raw.state==="AVAILABLE" && (raw.hasPermission!==true || raw.featureState!=="ENABLED" || !Array.isArray(raw.blockers) || raw.blockers.length!==0)) return unknown("Available action has conflicting authority.");
  if (raw.completionDependsOn!==null) {
    if (typeof raw.completionDependsOn!=="string" || !object45(d.features[raw.completionDependsOn]) || raw.completionAvailable!==((d.features[raw.completionDependsOn] as Record<string,unknown>).state==="ENABLED")) return unknown("Completion dependency is inconsistent.");
  }
  if (!["AVAILABLE","DENIED","UNAVAILABLE"].includes(String(raw.state)) || typeof raw.requiredPermission!=="string" || raw.requiredPermission.length===0 || !Array.isArray(raw.blockers) || !raw.blockers.every(x=>typeof x==="string") || typeof raw.completionAvailable!=="boolean") return unknown("Action authority is incomplete.");
  return {state:raw.state as "AVAILABLE"|"DENIED"|"UNAVAILABLE",allowed:raw.state==="AVAILABLE",requiredPermission:raw.requiredPermission,blockers:raw.blockers as string[],completionAvailable:raw.completionAvailable,completionDependsOn:raw.completionDependsOn as string|null};
}
