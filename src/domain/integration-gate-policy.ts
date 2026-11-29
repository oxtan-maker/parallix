/** Gate outcomes are ordered; a plan never claims execution. */
export function integrationGateDisposition(facts: {
  skipped?: boolean; required: boolean; ok: boolean; cancelled?: boolean;
}): 'mandatory-missing' | 'unconfigured' | 'passed' | 'cancelled' | 'failed' {
  if (facts.skipped) { return facts.required ? 'mandatory-missing' : 'unconfigured'; }
  if (facts.ok) { return 'passed'; }
  return facts.cancelled ? 'cancelled' : 'failed';
}
