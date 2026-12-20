/**
 * test-categories.ts — the registry of runnable suites.
 *
 * A suite's path declares what it is. Entries are test-root-relative paths,
 * never basenames; test/lib/test-layout-validation.ts rejects a suite no list
 * names, a suite two lists name, and an entry that points at nothing.
 *
 * - `WORKFLOW_E2E_TESTS`  scripted journeys through the real CLI, shared agent
 *   mocks and the shipped web host. They run together as one npm test with
 *   one CPU budget and need no credentials, model or provider, so GitHub runs
 *   the same list.
 * - `LIVE_E2E_TESTS`      real agents, Jev and Docker Forgejo. Local only, run
 *   by their own commands and never by `npm test`.
 * - everything below `test/repository/` is a repository rule or a packaging,
 *   script or runner guard, run by `npm run test:repository`.
 */

export const WORKFLOW_E2E_TESTS: readonly string[] = [
  'e2e/lifecycle/draft-intake.test.ts',
  'e2e/lifecycle/draft-preflight.test.ts',
  'e2e/lifecycle/draft-recovery.test.ts',
  'e2e/lifecycle/draft-wave.test.ts',
  'e2e/lifecycle/draft-worktree.test.ts',
  'e2e/lifecycle/active-checkpoints.test.ts',
  'e2e/lifecycle/active-gates.test.ts',
  'e2e/lifecycle/active-resume.test.ts',
  'e2e/lifecycle/active-worktree.test.ts',
  'e2e/lifecycle/review-diff.test.ts',
  'e2e/lifecycle/review-entry.test.ts',
  'e2e/lifecycle/review-findings.test.ts',
  'e2e/lifecycle/review-publication.test.ts',
  'e2e/lifecycle/review-recovery.test.ts',
  'e2e/lifecycle/review-verdict.test.ts',
  'e2e/lifecycle/integration-closeout.test.ts',
  'e2e/lifecycle/integration-conflict.test.ts',
  'e2e/lifecycle/integration-contention.test.ts',
  'e2e/lifecycle/integration-dirty.test.ts',
  'e2e/lifecycle/integration-evidence.test.ts',
  'e2e/lifecycle/integration-feature.test.ts',
  'e2e/lifecycle/integration-gates.test.ts',
  'e2e/lifecycle/integration-receiving.test.ts',
  'e2e/lifecycle/integration-recovery.test.ts',
  'e2e/lifecycle/integration-stash.test.ts',
  'e2e/lifecycle/handoff-closeout.test.ts',
  'e2e/lifecycle/handoff-gates.test.ts',
  'e2e/lifecycle/handoff-limits.test.ts',
  'e2e/lifecycle/handoff-owners.test.ts',
  'e2e/lifecycle/handoff-publication.test.ts',
  'e2e/lifecycle/handoff-repair.test.ts',
  'e2e/lifecycle/handoff-revisions.test.ts',
  'e2e/lifecycle/handoff-start.test.ts',
  'e2e/lifecycle/handoff-stop.test.ts',
  'e2e/lifecycle/mission-lifecycle.test.ts',
  'e2e/lifecycle/runtime-capacity.test.ts',
  'e2e/lifecycle/runtime-routing.test.ts',
  'e2e/lifecycle/runtime-ownership.test.ts',
  'e2e/lifecycle/runtime-persistence.test.ts',
  'e2e/lifecycle/runtime-configuration.test.ts',
  'e2e/lifecycle/runtime-provider.test.ts',
  'e2e/operations/reports.test.ts',
  'e2e/operations/fleet.test.ts',
  'e2e/operations/attention.test.ts',
  'e2e/operations/discovery.test.ts',
  'e2e/operations/cancel.test.ts',
  'e2e/operations/imports.test.ts',
  'e2e/presentation/web-draft.test.ts',
  'e2e/presentation/web-operations.test.ts',
  'e2e/presentation/package-content.test.ts',
];

export const LIVE_E2E_TESTS: readonly string[] = [
  'e2e/agents/repeat-review-classification.test.ts',
  'e2e/agents/real-agent-smoke.test.ts',
  'e2e/agents/recovery-retrieval.test.ts',
  'e2e/agents/run-history-retrieval.test.ts',
];
