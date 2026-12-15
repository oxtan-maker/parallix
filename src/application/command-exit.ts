/**
 * Invocation-owned bounded-exit tokens (PX-0109). Every `commandInvocation`
 * throw site issues a fresh frozen token and catches only that token, so a
 * nested invocation rethrows a foreign one instead of consuming it.
 * Application use cases recognize genuine bounded exits by membership in the
 * issued-token registry — never by an object's shape — so an independent
 * rejection that merely carries the token's kind stays an ordinary error with
 * its own failure publication.
 */
const issuedCommandExits = new WeakSet<object>();

/** Issues a fresh token owned by exactly one invocation's catch boundary (PX-0109). */
export function createCommandExitToken(): Readonly<{ kind: 'command-exit' }> {
  const token = Object.freeze({ kind: 'command-exit' });
  issuedCommandExits.add(token);
  return token;
}

/** True only for a token some invocation issued; a lookalike is an ordinary rejection (PX-0109). */
export function isBoundedCommandExit(value: unknown): boolean {
  return typeof value === 'object' && value !== null && issuedCommandExits.has(value);
}
