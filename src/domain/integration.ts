export const INTEGRATION_MODES = ['local'] as const;

export type IntegrationMode = typeof INTEGRATION_MODES[number];

/** A repository that configures no mode integrates locally, as it always has. */
export const DEFAULT_INTEGRATION_MODE: IntegrationMode = 'local';

export function isIntegrationMode(value: unknown): value is IntegrationMode {
  return typeof value === 'string' && (INTEGRATION_MODES as readonly string[]).includes(value);
}

/** The configuration error text for an unsupported mode: names the value and the allowed set. */
export function integrationModeIssue(value: unknown): string {
  return `integration.mode ${JSON.stringify(value)} is not a supported integration mode. Allowed values: { ${INTEGRATION_MODES.join(', ')} }`;
}

/**
 * Absent mode means `local`. Any other unrecognised value fails closed rather
 * than degrading to a default, because guessing the merge authority is worse
 * than refusing to run.
 */
export function parseIntegrationMode(value: unknown): IntegrationMode {
  if (value === undefined || value === null) { return DEFAULT_INTEGRATION_MODE; }
  if (!isIntegrationMode(value)) { throw new Error(integrationModeIssue(value)); }
  return value;
}
