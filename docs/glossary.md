---
title: Glossary
description: Hugi's domain language for lanes, runs, verdicts, images, and how a repository comes to trust its verdicts. Use these terms in code, docs, and reviews.
---
# Hugi Glossary

Hugi runs a repository's macOS CI lanes in throwaway VMs on its own host and reports each verdict to GitHub. These terms name what it runs, what it produces, and how a repository comes to rely on it.

## Running

**Lane**:
One job, with its matrix values fixed, that a repository's lane declaration names for Hugi to run on macOS. The job's workflow file, GitHub's or a Hugi workflow, is the lane's only definition, except that a lane declared with `tools: mise` also takes tools from the repository's mise config. A job that runs `jdx/mise-action` declares that source itself.
_Avoid_: Job (when Hugi's unit is meant), pipeline, check

**Step plan**:
The ordered steps of a lane, read from the workflow file at a commit.
_Avoid_: Script, recipe

**Run**:
One execution of a lane at a commit, in its own VM. For a pull request, that commit is its merge commit.
_Avoid_: Build, attempt

**Merge commit**:
The merge of a pull request's head into its base branch that GitHub keeps at `refs/pull/<n>/merge`. A pull-request run checks it out and reads the lane declaration and workflows there; its verdict is posted on the head commit.
_Avoid_: Test merge, merge ref (when the commit is meant)

**Candidate**:
A commit with one lane that still lacks a verdict, which the coordinator's queue holds until a run takes it. The lane is one that the commit's event selects: its workflow's trigger starts it for the event, and its job's `if:` holds. A pull request's candidate is its head commit, where the verdict is posted, though the lane was selected at its merge commit. A lane with a `pending` status and no run in flight is a candidate again, so the queue is derived from GitHub's state alone.
_Avoid_: Job, task, queue entry

**Verdict**:
The pass or fail Hugi reports for a lane at a commit, with its logs. A pull request's verdict is reported on its head commit, though its run tested the merge commit. A lane that cannot be read, a lane whose tools cannot be resolved, a failing step, and a timeout are all fail verdicts. A run that Hugi interrupts, that fails to clone or boot its VM, that loses its VM mid-run, or that cannot fetch or read the source yields no verdict, because the failure lies outside the lane's steps. So does a run whose VM run fails unexpectedly, a fault in Hugi itself. So does a pull request with no current merge commit: one that is closed, has a conflict, whose merge GitHub has not yet computed for its head, or that moved while Hugi read it. A lane selection that picks nothing to run, such as a missing job or a job whose `if:` is false for the event, is a usage error and yields no verdict either. In the coordinator, a missing job refuses the lane declaration, and a job whose trigger or `if:` leaves it out for the event has no run and no status.
_Avoid_: Result, status (except for the GitHub commit status that carries a verdict, or the declaration status that reports a refused lane declaration)

**Run page**:
The read-only page `hugi serve` serves for one run, from its record and step logs, which a lane status's Details link opens. It shows the verdict, the run's facts, and every step with its log.
_Avoid_: Dashboard, run view, log viewer

**Hosted result**:
The outcome of the same lane at the same commit on GitHub's hosted runners, which shadow compares verdicts against: a pass, or a fail for a failed or timed-out job. For a pull request, both are reported on the head commit, but the hosted run may have tested an older merge commit than Hugi's run.
_Avoid_: Hosted verdict

**Hugi workflow**:
A workflow-syntax file under `.github/hugi/` that holds a repository's promoted lanes. GitHub never runs it. Hugi reads it like any workflow, `on:` block included.
_Avoid_: Shadow workflow, private workflow

**Workflow tools**:
The tools Hugi resolves for a lane from its job's setup actions and the repository's Rust toolchain files, installed before the job's steps run. Under `tools: mise`, the repository's mise config adds to them and must agree with them. A `jdx/mise-action` step adds no workflow tools: it installs from the config at its own step, and the config must agree with them too.
_Avoid_: Toolchain (for the whole set), setup tools

**Tool environment**:
The `PATH` and tool variables every step of a run gets, computed once by Hugi from the installed tools, so a step runs its tools directly and not through mise's shims. Under `tools: mise`, the steps after "Install tools from mise config" get it merged with the tools the repository's mise config installs. After a `jdx/mise-action` step, the action's `PATH` additions, shims included, come before it, as on GitHub's runner.
_Avoid_: Shims, toolchain environment

**Golden image**:
The VM image every run is cloned from, holding the toolchains and warm package caches the enrolled lanes need.
_Avoid_: Base image, template, snapshot

## Admission

**Enrolment**:
The admission of a repository to Hugi, recorded outside the repository.
_Avoid_: Registration, onboarding, subscription

**Lane declaration**:
The repository's `.github/hugi.yaml`, read at the commit under test, which points at the workflow jobs and matrix values that are its lanes. For a pull request it is read at the merge commit. A declaration Hugi refuses is reported as one failure status on the commit (for a pull request, its head commit), the declaration status, and Hugi runs none of that commit's lanes.
_Avoid_: Lane list, manifest, hugi config

**Allowlist**:
The authors, recorded outside the repositories, whose pull requests Hugi runs. Commits on an enrolled repository's default branch run without it.
_Avoid_: Whitelist, trusted users

## Authority

**Shadow**:
The period in which an enrolled repository's verdicts are posted as advisory statuses and compared with the hosted results, while nothing depends on them.
_Avoid_: Dry run, trial, beta

**Promotion**:
The change that makes a repository's verdict a required check and moves its lanes' jobs out of GitHub's workflow into a Hugi workflow, so GitHub no longer runs the lanes' macOS jobs. A person decides it from the comparison report, once an outage alert and a rehearsed fallback exist.
_Avoid_: Graduation, cutover

**Fallback**:
The reversal of a promotion while Hugi cannot give a repository its verdicts: one settings change swaps the required checks from the lanes' statuses to their hosted jobs' checks, then a commit moves the jobs back into GitHub's workflow. Ending it is a promotion again.
_Avoid_: Rollback, failover, demotion

**Comparison report**:
What `hugi compare` prints: each lane status Hugi posted on the commits it finds in a window, set beside the hosted result of the same lane at the same commit and classed as agreeing, disagreeing, differing in selection, or not comparable. It is evidence for a promotion, never a decision.
_Avoid_: Scorecard, match rate, shadow report

**Not comparable**:
The class of a comparison entry where one side has nothing to set beside the other: Hugi has no verdict, GitHub no longer serves the merge commit Hugi tested, the commit heads more than one pull request, the lane is promoted or not declared, or the hosted job cannot be paired by its name, is unfinished, has no hosted run, was cancelled, or ended some other way. Such an entry neither supports nor counts against a promotion.
_Avoid_: Skipped, ignored
