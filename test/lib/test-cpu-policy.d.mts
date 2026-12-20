/** The native runner and TypeScript test planner share this budget boundary. */
export interface CpuBudgetPolicy {
  /** One CPU budget for the whole scripted run, in milliseconds. */
  workflowMs: number;
  cases: { defaultMs: number; plain: Record<string, number> };
}
export const WORKFLOW_CPU_CEILING_MS: number;
export function positiveCpuBudget(value: unknown, name: string): number;
export function readCpuBudgetPolicy(root: string): CpuBudgetPolicy;
export function suiteCpuBudget(policy: CpuBudgetPolicy, options?: { env?: NodeJS.ProcessEnv }): number;
