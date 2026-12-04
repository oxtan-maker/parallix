/** Observe injected exits, retaining their control token identity through cleanup. */
export function observeCommandExits(options: Record<string, unknown>) {
  let code: number | null = null;
  let reason: string | null = null;
  let termination: { error: unknown } | null = null;
  const observed: Record<string, unknown> = {};
  for (const key of ['exit', 'exitFn'] as const) {
    const exit = options[key];
    if (typeof exit !== 'function') { continue; }
    observed[key] = (value?: number, why?: string | null) => {
      if (value) { code = value; reason = why ?? null; }
      try {
        return (exit as (_code?: number, _reason?: string | null) => unknown)(value, why);
      } catch (error) {
        termination = { error };
        throw error;
      }
    };
  }
  /** `reason` is the concrete blocker the workflow reported with a failing exit, when it named one. */
  return { options: observed, failure: () => code, reason: () => reason, terminatedWith: (error: unknown) => termination !== null && termination.error === error };
}
