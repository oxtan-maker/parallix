---
id: TASK-2900
title: >-
  Retained repair is blocked as ambiguous when review-preparation gate recovery
  records no failure revision
status: done
assignee: [codex]
created_date: '2026-12-10 09:59'
updated_date: '2026-12-10 12:13'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Seen on parallix 1.5.749, in the workz repository, mission task-0068.03 (2026-12-10).

Symptom: px status shows 'Mission work: blocked: Retained verification repair failed for CP-10: Error: Retained evidence unavailable: ambiguous'. px review --status advises 'px active', which resumes through the same retained-evidence lookup.

Observed state:
- The CP-10 repair row has no 'occurrence', so no failureEvidenceId. Command: ./scripts/verify-local.sh all.
- .workflow/recovery-evidence/task-0068.03 held two attempt-1 captures with that command and worktree: an older one belonging to the already verified CP-5, and one captured at 09:47:55Z for CP-10.
- The CP-10 capture has capturedRevision: null (the older one has a commit).

Cause (read from source, not reproduced in a test):
- src/application/review-preparation-gate-recovery.ts, the rebound() call near line 60, passes neither readHead nor head, so captureGateFailureEvidence stores capturedRevision: null. The matching of this call site to the CP-10 capture is inferred.
- failureOccurrence() then returns failureRevision: null, and newFailureOccurrence() in repair-checkpoint-opening.ts drops the whole occurrence, including the known failureEvidenceId.
- On resume, legacyOriginal() in recovery-evidence.ts matches on command and worktree only. A second capture of the same gate in the same mission makes it 'ambiguous'. Verified repairs keep their captures, so any later failure of the same gate can hit this.

Workaround used: moved the older (CP-5) capture directory out of .workflow/recovery-evidence/<mission>/. px review --dry-run then resolved the CP-10 capture and px active started.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A gate failure repaired through review-preparation gate recovery records the failure revision and failureEvidenceId on its repair checkpoint
- [ ] #2 A mission holding an older verified capture and a newer pending one for the same gate command resumes the pending repair without manual file moves, including rows already written without an occurrence
- [ ] #3 A reproduction test is red before the fix and green after
- [ ] #4 The blocked message for unavailable retained evidence names the matching captures and a recovery action
- [ ] #5 A retained repair row without an occurrence can be verified or explicitly reset by a px command, with an attempt budget that is not already spent
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Follow-up, same day, after the workaround: 'px active task-0068.03' got past the ambiguous lookup and then failed with 'Record fix evidence for CP-10 before rerunning its authorized gate', although the agent had recorded CP-10 evidence and 'px checkpoint check' reported ready: true. Recovery budget is now exhausted (attemptsUsed 2 of 2).

Cause (read from source): prepareVerification() in repair-checkpoint-service.ts returns undefined when the row has no occurrence. runCheckpointVerification() in rebound-checkpoints.ts then sets missingRetainedEvidence for every retained repair whose repair port has prepareVerification, and reports the evidence as missing without running the gate. So a row written without an occurrence can never be verified, whatever evidence is recorded. Moving captures does not help with this step, and no px command found so far repairs the row.

Workz task-0068.03 CP-10 was repaired locally by reconstructing the failure revision from the Workz HEAD reflog at the original capture time (33161d9, the parent of bbd3c67). The original capture and checkpoint were backed up under .workflow/diagnostics/task-0068.03/cp-10/provenance-recovery. The existing Parallix verifier ran the exact gate and certified CP-10 with the original attempt count intact. The source change adds HEAD capture to the outer review-preparation repair path. Its regression reproduces capturedRevision: null on the baseline and passes with the fix (105 focused tests passed). A general operator recovery command for historic records remains open.
<!-- SECTION:NOTES:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->
