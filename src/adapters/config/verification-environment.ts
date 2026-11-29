export const VERIFICATION_WORKFLOW_ENV = 'PARALLIX_VERIFICATION_WORKFLOW';

export function verificationWorkflowTag(operation: string, generation: string | number): string {
  return `${generation}:${operation}`;
}

/** Verification commands exercise isolated state; they are not workflow writers. */
export function verificationEnvironment(inherited: NodeJS.ProcessEnv, { overridesProcessEnv = false } = {}): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of ['PARALLIX_WORKFLOW_OPERATION', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_AGENT_LAUNCH']) {
    // Undefined removes the variable even when the runner overlays this on process.env.
    if (overridesProcessEnv) { env[key] = undefined; }
    else { delete env[key]; }
  }
  return env;
}
