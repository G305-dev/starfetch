import { A8A9_ENABLED_VALUE, A8A9_FLAGS, A8A9Feature, D35_SUPPORT_INTAKE_APPROVED } from './a8a9.constants';

/**
 * Phase A8/A9 runtime configuration (read once by AdminConfigService; never throws). Each gate is exactly `approved-v1`
 * = on; anything else = off. Dependent gates never turn their parent on: DOCUMENT_DOWNLOADS needs DOCUMENTS; manual
 * intake needs SUPPORT and stays BLOCKED by the D-35 code constant whatever the variable says. The A2 governance flag is
 * applied by AdminConfigService.
 */
export interface A8A9Config {
  requested: Record<A8A9Feature, boolean>;
  effective: Record<A8A9Feature, boolean>;
  problems: string[];
}

export function parseA8A9Config(env: NodeJS.ProcessEnv): A8A9Config {
  const requested = Object.fromEntries(Object.entries(A8A9_FLAGS).map(([k, v]) => [k, env[v] === A8A9_ENABLED_VALUE])) as Record<A8A9Feature, boolean>;
  const effective = { ...requested };
  const problems: string[] = [];
  if (requested.DOCUMENT_DOWNLOADS && !requested.DOCUMENTS) {
    effective.DOCUMENT_DOWNLOADS = false;
    problems.push(`${A8A9_FLAGS.DOCUMENT_DOWNLOADS} (needs ${A8A9_FLAGS.DOCUMENTS})`);
  }
  if (requested.SUPPORT_MANUAL_INTAKE) {
    effective.SUPPORT_MANUAL_INTAKE = requested.SUPPORT && D35_SUPPORT_INTAKE_APPROVED;
    if (!D35_SUPPORT_INTAKE_APPROVED) problems.push(`${A8A9_FLAGS.SUPPORT_MANUAL_INTAKE} (ignored: D-35 support intake unresolved)`);
    else if (!requested.SUPPORT) problems.push(`${A8A9_FLAGS.SUPPORT_MANUAL_INTAKE} (needs ${A8A9_FLAGS.SUPPORT})`);
  }
  return { requested, effective, problems };
}
