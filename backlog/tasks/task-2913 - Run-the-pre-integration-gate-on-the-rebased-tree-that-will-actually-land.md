---
id: TASK-2913
title: Run the pre-integration gate on the rebased tree that will actually land
status: backlog
assignee: []
created_date: '2026-12-23 00:30'
labels:
  - bug
  - integrate
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
In the visualBoard repository (branch `rust-refactoring`), `px integrate` of `px-0127` landed `c08d7e491`, a tree that does not build: `server/server/Cargo.toml` contains two `[dev-dependencies]` tables, one from the branch and one from a mission landed shortly before. The repository has `requirePreIntegration` set with one gate that runs `cargo test`, which fails on that tree immediately.

Mechanism: the gate passed on the branch before `px integrate` rebased it. The mission landed just before had added the other table. The rebase had no textual conflict, and the recorded pass was carried over the completed rebase (`runCurrency` in `src/adapters/verification/integration-verification-proof.ts` returns `carried` for a completed rebase lineage with the same toolchain and scope, and `passingIntegrationReceiptApplies` accepts that in `equivalent` mode). So run `3b3811a5-c05e-49b4-8dce-99fd7bb700fc` never tested the landed tree.

Carrying the evidence is the intended behavior of TASK-2879. It is usually harmless. It shows up when several missions that touch the same files land within minutes of each other.

Operator workaround: run the backend gate on the integration branch after every integration.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A gate result is not carried over a rebase that brought in base changes overlapping the files the mission changes, or the repository can choose to always rerun.
- [ ] #2 Two missions that each add the same section to one manifest cannot both land without the gate failing for the second.
<!-- AC:END -->
