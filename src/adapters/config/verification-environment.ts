import { DEEPINFRA_API_KEY, DEEPINFRA_CREDENTIAL_FD } from './deepinfra-environment.js';

export const VERIFICATION_WORKFLOW_ENV = 'PARALLIX_VERIFICATION_WORKFLOW';

const EXECUTION_ATTRIBUTION = new Set([VERIFICATION_WORKFLOW_ENV, 'PARALLIX_OPERATION_CAPTURE', 'PARALLIX_GATE_OWNER']);
const LIFECYCLE_LABELS = new Set(['PARALLIX_PHASE', 'PARALLIX_MISSION_SLUG', 'PARALLIX_CHECKOUT_PATH']);

export function verificationWorkflowTag(operation: string, generation: string | number): string {
  return `${generation}:${operation}`;
}

/** Verification commands exercise isolated state; they are not workflow writers. */
export function verificationEnvironment(inherited: NodeJS.ProcessEnv, { overridesProcessEnv = false } = {}): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of ['PARALLIX_WORKFLOW_OPERATION', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_AGENT_LAUNCH', DEEPINFRA_API_KEY, DEEPINFRA_CREDENTIAL_FD]) {
    // Undefined removes the variable even when the runner overlays this on process.env.
    if (overridesProcessEnv) { env[key] = undefined; }
    else { delete env[key]; }
  }
  return env;
}

/** Project proof inputs without changing what the child receives. */
export function verificationEnvironmentInputs(environment: NodeJS.ProcessEnv, clearsLifecycleLabels: boolean) {
  return Object.entries(environment)
    .filter(([key, value]) => value !== undefined && !EXECUTION_ATTRIBUTION.has(key)
      && !(clearsLifecycleLabels && LIFECYCLE_LABELS.has(key)))
    .sort(([left], [right]) => left.localeCompare(right));
}
