import { createReviewWorkflowAdapter } from '../../src/adapters/review/review-commands.js';
import { ReviewCommandUseCase } from '../../src/application/review-command-use-case.js';
import { createReviewCommand } from '../../src/interfaces/cli/review.js';
import { submitReviewDecision, type ReviewVerbPorts } from '../../src/interfaces/cli/review-verbs.js';
import { missionExecutionContext } from '../fixtures/mission-execution-context.js';

type ReviewCommandOptions = NonNullable<Parameters<typeof createReviewWorkflowAdapter>[0]>;

/** Give direct adapter tests the checked context that production composition supplies. */
export function withReviewMutationContext(options: ReviewCommandOptions): ReviewCommandOptions {
  if (options.resolveExecutionContextFn) { return options; }
  return {
    ...options,
    rootDir: options.rootDir ?? '/fixture',
    resolveExecutionContextFn: (slug, root) => ({ ok: true, context: missionExecutionContext({
      missionId: slug,
      missionWorktree: options.rootDir ?? root,
      baseWorktree: options.rootDir ?? root,
    }) }),
  };
}

/** Run CLI decision flags with the fixture's existing Mission authority. */
export function reviewDecisionCommand(ports: ReviewVerbPorts) {
  return createReviewCommand(new ReviewCommandUseCase(createReviewWorkflowAdapter({
    rootDir: '/fixture',
    exit: code => { throw new Error(`Unexpected review exit ${code}`); },
    inferSlugFn: explicit => ports.resolveSlug(explicit),
    resolveExecutionContextFn: slug => ports.resolveExecutionContext(slug),
    reviewDecision: input => submitReviewDecision(ports, input),
  })));
}
