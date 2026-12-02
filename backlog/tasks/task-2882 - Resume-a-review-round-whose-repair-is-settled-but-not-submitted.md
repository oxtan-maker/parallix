---
id: TASK-2882
title: Resume a review round whose repair is settled but not submitted
status: backlog
assignee: []
created_date: '2026-12-02 10:25'
updated_date: '2026-12-02 10:38'
labels:
  - bug
  - harness
dependencies: []
references:
  - TASK-2878
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
TASK-2878 fixed the handoff from active after repair completion. The resume path for a mission already in review is still open. Observed on px-0068.02 (2026-12-02): round 2 had custom approved and codex requesting changes, the implementer repaired and recorded resolutions for F5 and F6, and the branch moved from reviewed 84eb195f6 to 9d0e8bc29. The round stayed ready-for-next-round and nothing submitted it. px review stopped in verifyPreparedRound (src/adapters/review/review-round-open.ts) with 'Review preparation must submit the current round for px-0068.02 before reviewer setup.' px active stopped with 'active:execute is not eligible in review'. px status named px active as the next action while also saying 'Submit round 2 resolutions for re-review'. px review --status said to resume with px review. The failure summary reported 'exit unknown' and 'no output retained'; the diagnostic was only in the run stdout. The one way forward was the manual px review --submit, which no message names. Reuse the owners TASK-2878 names (continuesReviewPreparation, prepareStart, reviewPreparationNeeded, the submit-for-review lifecycle authority). Keep POMDP the sole owner of the next review or tests action. Add no parallel submit or resume path. Also check why the codex changes-requested outcome showed no findings in px status, and why a custom reviewer run that exited 1 is recorded completed and approved.
<!-- SECTION:DESCRIPTION:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 State matrix owned by one table-driven case set in the existing review-start contract suite (review-start-contract.test.ts) plus the real round-open adapter (no faked preparation port for the guard case). Rows: Mission status {review, active} x round status {awaiting-review, awaiting-implementation, ready-for-next-round, approved} x reviewPreparationPending {true, false} x resolutions {all recorded, some recorded, none} x candidate revision {same as reviewed, moved, moved while submission pending}. Every row asserts exactly one outcome: submitted and continued, refused with a named command, or untouched.
- [ ] #2 Entry matrix: each row above is exercised through every entry that reaches the round: plain px review, px review --continue, px review --submit, px active, px lead, the board Resume review action, and px review --status/--dry-run (reads only, zero writes). All entries reach the same single outcome per row.
- [ ] #3 Parent-red/fix-green: the px-0068.02 shape (status review, round 2 ready-for-next-round, resolutions F5/F6 recorded, no pending flag, branch moved from 84eb195f6 to a later revision, plain px review) is red on the parent and green with the fix, with the real verifyPreparedRound path in the loop. Another red-to-green case covers reviewPreparationPending true on a review-status Mission.
- [ ] #4 Idempotence and interruption: submitting twice, a retry after an interrupted submit, and two coordinators racing open exactly one next round, dispatch no duplicate review, repair or tests work, and never reuse an earlier approval for the moved revision.
- [ ] #5 Reviewer outcome cases: a reviewer approval from an earlier revision, a changes-requested outcome that carries no recorded findings (as codex did here), and a reviewer run that exited non-zero yet is recorded completed and approved are each classified from persisted facts and revision, and none is silently counted.
- [ ] #6 Advertised-action admissibility contract: for every row, each next action printed by px status, px review --status, px active and the board (including the review-recovery acknowledge-and-resume hint in src/application/review-recovery.ts) is checked against the same admission the command applies. No surface may print a command that the same state refuses. One shared owner derives the next action; surfaces do not recompute it.
- [ ] #7 Failure surface: when submission or admission is refused, the workflow failure summary carries Cause, the verbatim diagnostic and the exact recovery command. Cause: unknown, exit unknown, and no output retained fail the contract for a refusal that has a known diagnostic.
- [ ] #8 Authority is preserved: POMDP stays the sole owner of the next review or tests action, the submit-for-review lifecycle authority writes the submission, independent approval counts, dry-run writes, operator acknowledgment and approval coverage are unchanged, and no human-only blocker is auto-acknowledged.
- [ ] #9 No dead end by construction: one contract over the Mission state space (status x round status x pending flags x active, blocked, orphaned and exited workflow operations x revision drift x reviewer outcomes x gate and verification evidence x implementer and reviewer availability). For every reachable state the contract asserts at least one admitted next action that reaches a different state, or an explicit human-only blocker shown by px status, the board and px lead. A state where every command refuses with no named action fails the contract. The state enumeration is derived from the domain types so a new state cannot be added without a row.
- [ ] #10 Autonomy: px lead, the board Resume action and the review coordinator take the one admitted next action for every state the contract marks recoverable, within finite attempt budgets, and never create a parallel path, auto-acknowledge a human-only blocker, or loop on an action that was refused. A refused action changes what the surfaces show next, so the same refusal is not retried or advertised again.
- [ ] #11 Goal: no stall is left unfixed. Every workflow stall since 2026-09-14, found by refinement from raw px history and Mission evidence, ends fixed with a regression in its owning suite, or shown explicitly by every surface as a human-only blocker. Refinement builds that inventory and the wave; the wave is complete only when every class is covered.
- [ ] #12 Every stall class in refinement's inventory has a regression in its owning suite. Where an earlier fix is already covered, the evidence cites the exact test and shows it still asserts the stall shape, not only a nearby behavior. Tests deleted since 2026-11-20 are diffed for stall assertions, and any lost assertion is restored in the current owner.
<!-- AC:END -->





## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Guardrails for the implementer (this task is a follow-up to TASK-2878; read its owners first).
1. Reuse, do not add: the owners are continuesReviewPreparation, prepareStart, reviewPreparationNeeded, the submit-for-review lifecycle authority, verifyPreparedRound (src/adapters/review/review-round-open.ts), and review-recovery (src/application/review-recovery.ts). Change one of them in place. No new submit, resume, retry, repair, scheduling or reconcile path, flag, command or env switch. If a producer is replaced, verify production callers use the replacement and delete the superseded code and its redundant tests.
2. Do not loosen the guard: verifyPreparedRound keeps refusing a round that is truly unsubmitted. The fix makes the caller submit, or makes the refusal name the command. Do not delete the guard, widen its conditions, add a skip or force option, or catch and swallow the refusal.
3. Tests extend existing suites (review-start-contract, policy-action-contract, concurrent-policy-round-contract, review-recovery and status-read-model contracts). Trace the changed behavior to its owning suite and nearby assertions first. No new suite unless no owner exists and the boundary is stated. Task IDs go in case names, not suite names or file names. No weakened, deleted or merged assertions to make the change pass. Run focused suites only.
4. The guard case must use the real round-open adapter and real Mission state transitions. A faked preparation port, a hand-set reviewPreparationPending flag, or an in-memory store that cannot reach the refusal does not prove the fix.
5. Fix the class, not the example: the matrix in the acceptance criteria is the class. A rule or special case keyed to px-0068.02, to revision 84eb195f6, to codex or custom, or to this one message text is not accepted. Cite the owning symbol and file, never file:line from another file, and never a commit SHA in evidence.
6. Gates: add no verification gate and restore no removed gate. Do not edit gate configuration, CPU budgets, test categories or hooks. Any new integration case extends the existing integration owner and stays under its CPU limit. Unit cases stay inside the per-test time cap.
7. Do not rewrite production history, evidence, review rounds or the operator DB by hand or by script. Evidence is recorded through px checkpoint record only. Verify end to end in disposable state through the public px review, px status and px active commands.
8. Docs: update the live operator documentation only for the changed behavior (docs/operator-setup.md or README, following docs/doc-standards.md). No inventories, test evidence or incident narrative in live docs. No ADR history or dated notes.
9. Delivery: no NEL checkpoints, no line-budget compression, no file over the 500-line production cap.

Stall inventory seed for refinement (starting points only; refinement derives the inventory from raw px history and Mission evidence and adds every class found beyond this list). Prior stall-class tasks since 2026-09-14: TASK-2619 (review start/recovery for file-free Missions), TASK-2630 (rejected squash payload recovery), TASK-2644 (integration resume after transient gate retry), TASK-2646 (skip marker misses after rebound), TASK-2729 (SIGTERM fallback without persisted block), TASK-2756 (explicit px active clear retained execution blockers), TASK-2757 (failed verification repair resume), TASK-2759 (acknowledge retained blockers on operator continue), TASK-2779 (act-on-review recovery policy), TASK-2792 (workflow ownership after Ctrl-C), TASK-2799 (human-only blockers visible in attention), TASK-2803 (corrected checkpoint blockers before handoff), TASK-2806 (finish review workflows after completed recovery), TASK-2814 (failed review workflows visible to px lead), TASK-2824 (pending integration repair assessment), TASK-2826 (px review survives client termination, orphaned rounds), TASK-2831 and TASK-2833 (approved integration repair resume and deadlock), TASK-2839 (orphaned review recovery across web and CLI), TASK-2855 (historical PR review provenance on newer round), TASK-2875 (orphaned test workers on cancel), TASK-2878 (active repair handoff), TASK-2880 (gate identity on retained repair resume), TASK-2881 (stale verdict masks missing verdict), DRAFT-001 (retained review repair from px active; its classification was withdrawn pending a reproduction, so the audit must either reproduce or close it with evidence), and this task's px-0068.02 case. Recent unresolved evidence to classify first: px-0068.02 run workflow-da948485-a558-4baa-9aae-12940e894932 and the px active admission refusal at 2026-12-02 10:14.
Refinement owns sizing: px draft goes through the stall history, builds the inventory, and creates the wave and its children. Every stall class found must be assigned to a child with its fix and regression, and none may be left out, deferred, or accepted as unresolved. This task states the goal and the guardrails; it does not prescribe the split.
<!-- SECTION:NOTES:END -->
