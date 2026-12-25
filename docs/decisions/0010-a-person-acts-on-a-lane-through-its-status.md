---
type: adr
title: ADR-0010 - A person acts on a lane through its commit status
description: Running a lane again posts pending on its commit, and canceling a run posts error. The queue still comes only from GitHub's statuses, so Hugi stores no request.
status: accepted
created: 2026-12-25
modified: 2026-12-25
---
# ADR-0010 - A person acts on a lane through its commit status

This record amends [ADR-0005](0005-pull-requests-run-on-the-merge-commit.md) in two places. It changes nothing else that record decides:

- One of its consequences says that Hugi has no re-run, so a new head commit is the remedy for a status that should not stand. A lane's status now has a re-run. A refused declaration's status, `hugi`, still has none.
- One of its consequences says that a lane runs once per head commit. It now runs again each time a person asks.

## Context

Hugi derives its queue from the lanes that no final status settles ([ADR-0001](0001-github-never-schedules.md)). It stores no queue, so a restart loses nothing. A person who wanted a lane to run again had to push a commit, and nobody could stop a run that was no longer needed.

A control that kept its own list of requests would be a second source of truth beside GitHub. The two could disagree after a restart, and a request could outlive the commit it was for.

## Decision

Each control is one commit status, which the existing rules already read:

- **Run again** posts `pending` on the lane's commit. `pending` settles nothing, so the next poll queues the lane.
- **Cancel** stops the run and posts `error`. `error` settles the lane, so it stays canceled until someone runs it again or the commit is replaced.

Hugi stores neither request. It remembers in memory who asked, and when. That words the pages, ends a wait, keeps a second press from posting again before the next poll, and names the browser in the next run's record. No lane runs or stays canceled because of it, so a restart may lose it.

The allowlist still decides who may run ([ADR-0004](0004-lanes-declared-in-hugi-yaml.md)). A lane that runs again passes through the poll, so no control can admit a commit that the poll would not.

A verdict outranks a cancel, and a cancel outranks every other end. If the steps end with a verdict, the verdict is posted. If they end without one, or the service stops, the run stays canceled.

## Considered options

- **Interrupt the run and post nothing.** An interrupted run has no verdict, so the coordinator would start it again after its retry delay.
- **Post `failure` for a canceled run.** It would claim a verdict on code that was not tested, and `hugi compare` would count it.
- **Keep a list of requests on disk.** It needs its own recovery, and its own rules for commits that move.
- **Start the lane at once, without the poll.** It would need a second path to select, admit, and order a lane.

## Consequences

- A canceled lane blocks a merge where the lane is required, because GitHub does not count `error` as a pass.
- Run again replaces the status that was on the commit. GitHub keeps the earlier ones, and `hugi compare` shows them.
- A lane runs again at the merge that is current then, which can differ from the one that failed.
- If GitHub refuses the status of a canceled run and Hugi restarts before it is posted, the lane runs again. A verdict that is not posted yet has the same limit.
