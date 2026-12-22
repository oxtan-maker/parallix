# Repository instructions

## graphify

If `graphify-out/graph.json` exists, query from the active worktree with `graphify query "<question>" --graph "$(pwd)/graphify-out/graph.json"`; use the same path for `path` and `explain`. If absent, run `/graphify .` to build it or read source directly. Parallix updates existing graphs after successful squash integration on the receiving base worktree; edits, review and checkpoints do not trigger updates.

## Documentation

Read `docs/doc-standards.md` before editing root or `docs/` Markdown. Update live documentation for changed user-facing behavior, constraints, or rationale; keep internal documentation to a minimum. Keep implementation inventories and test evidence out of live docs.

## Git

Push mission branches only to `review` (Forgejo), never to `origin` (GitHub). Only `main` may be pushed to `origin`.

## Implementation

Before adding an implementation, inspect and reuse the existing owner when its contract matches; when replacing one, verify that production callers use the replacement, preserve distinct behavioral assertions, and remove the superseded implementation and redundant tests.

Mission sizing and splitting belong to the drafter. The drafter estimates NEL and splits oversized missions before execution. NEL is not an implementation or review requirement: do not add NEL checkpoints, acceptance criteria, caps, or blockers, and do not compress code to meet a line budget. Implementers deliver the drafted behavior; reviewers assess correctness, verification and maintainability without enforcing NEL.

Preserve ports and adapters, dependency direction, typed application ports,
composition authority and adapter boundaries. Before changing an architectural
principle, stop dependent implementation, present measured evidence,
alternatives, behavioral risks and a proposed decision, then obtain an
explicit subsequent operator decision.

Keep production files under `src/` and `web/` at or below 500 lines and test
files at or below 1,000. Only existing exceptions in
`test/repository/rules/file-size-cap.test.ts` apply. Reduce that debt through
cohesive refactoring. Group test execution without merging unrelated suites.

## Verification

Drafters, implementers, reviewers and repair agents must read and follow
[ADR 0057 — Current test strategy](docs/adr/0057-verification-tiers-and-trust-model.md#current-test-strategy)
before planning, choosing, changing or assessing tests.

The operator owns verification gates. When drafting work on Parallix itself,
record exactly one mission gate, `true`. Use `--gate true` for the mission
and `--child-gate true` for every wave child. The contract requires a gate,
and the verification policy already schedules the repository checks.
Do not add or restore any other gate.

Run focused checks and let Parallix run the full gates. Review guidance-only
changes directly. Implementers also exercise changed behavior manually
end to end unless that risks real data or statistics. Reviewers assess the
recorded evidence without running tests or project code.
