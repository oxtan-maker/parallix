import fs from 'node:fs';
import path from 'node:path';

export function positiveCpuBudget(value, name) {
  const budget = Number(value);
  if (!Number.isSafeInteger(budget) || budget <= 0) throw new Error(`invalid ${name} CPU budget`);
  return budget;
}

/** One total CPU budget for the whole scripted run, plus per-case limits. */
export const WORKFLOW_CPU_CEILING_MS = 800_000;

export function readCpuBudgetPolicy(root) {
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'test/lib/test-cpu-budgets.json'), 'utf8'));
  if (positiveCpuBudget(policy.workflowMs, 'workflow') > WORKFLOW_CPU_CEILING_MS) {
    throw new Error(`workflow CPU budget exceeds ${WORKFLOW_CPU_CEILING_MS / 1000} vCPU-seconds`);
  }
  positiveCpuBudget(policy.cases?.defaultMs, 'cases.defaultMs');
  if (!policy.cases.plain || typeof policy.cases.plain !== 'object') throw new Error('missing per-case CPU limits');
  for (const [file, value] of Object.entries(policy.cases.plain)) {
    if (!/\.test\.(?:ts|js)$/.test(file)) throw new Error(`invalid CPU file identity: ${file}`);
    positiveCpuBudget(value, `cases.plain.${file}`);
  }
  return policy;
}

/** The total the scripted run may spend; an override can only tighten it. */
export function suiteCpuBudget(policy, { env = process.env } = {}) {
  const cap = positiveCpuBudget(policy.workflowMs, 'workflow');
  const limit = env.PARALLIX_WORKFLOW_CPU_BUDGET_MS;
  return limit === undefined ? cap : Math.min(cap, positiveCpuBudget(limit, 'workflow override'));
}
