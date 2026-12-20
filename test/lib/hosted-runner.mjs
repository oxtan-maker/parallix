/** GitHub-hosted runners cannot honour local CPU budgets, so timing checks are suspended there. */
export function onGitHubActions() {
  return process.env.GITHUB_ACTIONS === 'true';
}
