---
title: Architecture decisions
description: Index of Hugi's architecture decision records and how each status binds the work.
---
# Architecture decisions

Each record explains a decision, its context, and the alternatives.
For the current operating instructions, start with [the guides](../README.md).

## How to use a record

- **Accepted** records govern plans and code. A conflict fails review.
- **Proposed** records describe an open decision. A conflict reopens the discussion.
- **Amendments** identify the exact passages they change. The older record links to each accepted amendment. Read the two together.
- **Superseded** and **deprecated** records preserve history. They no longer govern changes.

To change an accepted decision, supersede it or amend it in a new record.

## Records

| Record | Status | Decision |
| --- | --- | --- |
| [ADR-0001](0001-github-never-schedules.md) | accepted | Hugi schedules work. GitHub supplies commits and receives verdicts. |
| [ADR-0002](0002-verification-only.md) | accepted | Lanes verify code without secrets in the VM. |
| [ADR-0003](0003-one-throwaway-vm-per-run.md) | accepted | Each run uses a fresh clone of the golden image. Hugi deletes the clone after the run. |
| [ADR-0004](0004-lanes-declared-in-hugi-yaml.md) | accepted | Each repository selects lanes in `.github/hugi.yaml`. Promotion moves the jobs to a Hugi workflow. |
| [ADR-0005](0005-pull-requests-run-on-the-merge-commit.md) | accepted | Hugi tests the merge commit and reports on the head commit. |
| [ADR-0006](0006-a-lane-chooses-where-its-tools-come-from.md) | accepted | The workflow supplies tools. A lane can also use the repository’s mise configuration. |
| [ADR-0007](0007-a-workflow-installs-tools-from-its-mise-config.md) | accepted | The mise action runs at its own step in the guest. This amends ADR-0006. |
| [ADR-0008](0008-a-config-pinned-tool-wins-over-the-image-default.md) | accepted | Workflow tool variables take precedence over configuration variables, which override image defaults. This amends ADR-0006 and ADR-0007. |
| [ADR-0009](0009-the-mise-isolation-keeps-out-the-system-config.md) | accepted | Hugi's mise isolation also keeps out the system config. This amends ADR-0007 and ADR-0008. |
| [ADR-0010](0010-a-person-acts-on-a-lane-through-its-status.md) | accepted | Running a lane again and canceling a run are commit statuses. Hugi stores no request. This amends ADR-0005. |
| [ADR-0011](0011-where-the-mise-isolation-ends.md) | accepted | Hugi's mise isolation covers two places, and every other mise command reads the image's configs. A mise action step cannot set `MISE_CONFIG_FILE`. This amends ADR-0007 and ADR-0009. |
