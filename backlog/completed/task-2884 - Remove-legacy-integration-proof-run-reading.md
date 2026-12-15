---
id: TASK-2884
title: Remove legacy integration proof run reading
status: done
assignee: [codex]
created_date: '2026-12-02 19:55'
labels:
  - ai_sdlc
dependencies: []
references:
  - TASK-2879
  - TASK-2646
priority: medium
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
src/adapters/verification/integration-verification-proof.ts still reads integration run records written before the executor recorded its own run identity and timing. That compatibility has no current consumer, and each fallback guesses a value the record did not store.

Found while reviewing px-0095.04. A scan of every worktree on the operator machine found 9 integration-verification-proof.json records, and all 9 carry the full current shape: revision, run.startedAt, run.finishedAt, run.gateRunId, run.inputIdentity, run.toolchain, run.scope, run.owner and run.attempt. None use the legacy fallbacks. The recorder began writing run.startedAt around 2026-10-19.

Candidate fallbacks to remove, each only if no current record or consumer needs it:
- runTimes substitutes the proof's verifiedAt for a missing run.startedAt and finishedAt, so a record with no executor start still reports a run.
- storedRevision falls back to coveredCommit when revision is absent.
- compatibleRunScope accepts a record with no run.scope, and runCurrency treats a record with no inputIdentity as not current instead of invalid.

A record that no longer matches the current shape must be treated as absent evidence, so the gate runs again when no other valid evidence applies. Readers must use the recorded executor timing, revision and scope. The operator approved updating the stored format after CP-1 found that the reusable pass writer omitted the actual revision. Both writers now require the same executor fields, including explicit nulls where applicable.

Out of scope are gate-policy changes, migrations of existing records, additional compatibility readers and the SHA-keyed reuse rules of TASK-2883.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Before removing each fallback, confirm no current writer or consumer depends on it and record which records and call sites were checked.
- [ ] #2 A record missing a field the current writer always stores is treated as absent evidence: it never reports a run, never certifies a gate and never supersedes a validation marker.
- [ ] #3 The existing owning suites keep their current-shape assertions. Tests for a removed legacy shape are deleted or changed to the absent-evidence outcome, with the reason stated in the case name or comment.
- [ ] #4 Both ordinary and reusable records store the actual revision and required executor metadata. Remove the obsolete fallbacks.
- [ ] #5 Exercise px review and px integrate in a disposable repository and isolated Parallix state with a current-shape record and with a record missing run.startedAt. Show the current record reused and the old-shape record re-running its gate.
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->
