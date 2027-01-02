---
id: TASK-2915
title: >-
  Approving reviewer verdict is lost when review publication is already in
  progress
status: Backlog
assignee: []
created_date: '2027-01-01'
updated_date: '2027-01-02 00:33'
labels:
  - bug
dependencies: []
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Seen on 2027-01-01 in visualBoard, mission px-0197 (implementer `custom`, reviewers claude and codex, two approvals required). No duplicate found in the backlog.

The codex reviewer answered "Approve. No findings on revision 6985da26". The run then logged:

    [FAIL] Review publication is already in progress.
    [FAIL] could not record the reviewer verdict: Reviewer comment post failed: Review publication is already in progress.

`px status` showed `codex: waiting`, and the autonomous review stopped with `REVIEWER_NON_APPROVAL`, although both reviewers had approved. Running `px review px-0197` approved the mission.

Seen again the same day on visualBoard mission px-0202 (codex verdict, claude approved).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A verdict that cannot be published because another publication is in progress is retried or queued, not dropped
- [ ] #2 A publication failure is not reported as reviewer non-approval
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Seen again 2027-01-01 in parallix, mission task-2916 (PR #1156), review round 3. The `px active` log shows `could not record the reviewer verdict: Reviewer comment post failed: Review publication is already in progress.` twice. The codex approve review is on the PR and the log shows `review-codex-a1-mydkio7c · completed · approved`, but `px status` shows `codex [review-r3-2-codex]: waiting` and the review stopped with `REVIEWER_NON_APPROVAL`. The integration gate also failed in that round (dependency-audit and workflow), so the gate failure may contribute to the reset slot; not confirmed.

Seen again 2027-01-02 on task-2916 round 4 with all integration gates passing, so a gate failure is not required: claude and codex both published approvals on PR #1156 for the same revision, `px status` kept `codex [review-r4-1-codex]: waiting` and the review stopped with `REVIEWER_NON_APPROVAL`. The codex reviewer submitted its own verdict with `px review --submit-review approve --actor codex` from inside the run.
<!-- SECTION:NOTES:END -->
