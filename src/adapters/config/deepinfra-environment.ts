export const DEEPINFRA_API_KEY = 'DEEPINFRA_API_KEY';
export const DEEPINFRA_CREDENTIAL_FD = 'PARALLIX_DEEPINFRA_CREDENTIAL_FD';

/** Snapshot an environment for ordinary children, without provider credentials or the private transport marker. */
export function withoutDeepInfraCredential(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const forwarded = { ...source };
  delete forwarded[DEEPINFRA_API_KEY];
  delete forwarded[DEEPINFRA_CREDENTIAL_FD];
  return forwarded;
}
