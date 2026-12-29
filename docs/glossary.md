---
title: Hugi glossary
description: Terms for lanes, runs, verdicts, and the move from advisory statuses to required checks.
---
# Hugi glossary

An introduction can use familiar GitHub words such as *check* and *result*.
Once the reader knows Hugi's terms, use *lane* for the work and *verdict*
for Hugi's decision. A GitHub status carries that decision.

## Running a lane

**Lane** — One macOS workflow job with its matrix values fixed. A job without a matrix is one lane.

**Step plan** — The ordered steps Hugi reads for a lane at a commit.

**Run** — One execution of a lane at a commit in its own VM.

**Golden image** — The VM image Hugi clones for each run. It includes tools and package caches.

**Merge commit** — The commit GitHub prepares by merging a pull request's head into its base. Hugi tests this commit and reports on the head.

**Candidate** — A commit and selected lane that still need a verdict. For pull requests, the candidate names the head.

**Verdict** — Hugi's pass or fail for a lane at a commit. An interruption or infrastructure failure can leave a run [without a verdict](reference/run.md#exit-codes).

**Run page** — The page for a run's verdict, details, and step logs.

**Canceled run** — A run that someone [stopped from the dashboard](reference/controls.md#cancel). It has no verdict, and its lane does not run again by itself.

**Dashboard** — Hugi's [pages](reference/dashboard.md): home, the run list, the run pages, and the problems.

**Problem** — One or more errors that occur in exactly the same [failed runs](reference/problems.md).

**Usual pace** — The [median duration](reference/dashboard.md#usual-pace) of a lane's last 30 passes.

**Paired browser** — A browser that Hugi shows its pages to, after someone enters a [code](reference/pairing.md) from the Mac.

**Workflow tools** — The tools Hugi resolves from setup actions and Rust toolchain files before the job runs.

**Tool environment** — The search path and variables that make the [selected tools](reference/tools.md) available to a step.

## Selecting repositories and jobs

**Enrolment** — The operator's decision to include a repository in the [host configuration](reference/configuration.md).

**Allowlist** — The GitHub logins whose pull requests Hugi can run on enrolled repositories. Default branch commits do not use this list.

**Lane declaration** — The repository's [selection of jobs and matrix rows](reference/lanes.md) in `.github/hugi.yaml`.

**Declaration status** — A single failure status named `hugi` that explains why Hugi refused a declaration.

**Hugi workflow** — A workflow under `.github/hugi/` that defines promoted lanes. GitHub does not schedule it.

## Requiring a verdict

**Shadow** — The period when Hugi posts advisory statuses while GitHub still runs the same jobs.

**Hosted result** — The pass or fail from the matching job on a GitHub-hosted runner. A timeout counts as a failure.

**Comparison report** — A [comparison of lane statuses and hosted results](reference/compare.md) for a time window.

**Not comparable** — A report entry without enough evidence to compare verdicts. It gives no evidence for or against promotion.

**Promotion** — The change that requires a lane's Hugi status and moves the job from GitHub Actions into a Hugi workflow.

**Fallback** — The change that restores the hosted check requirement and then moves the job back into GitHub Actions.

[How Hugi works](how-it-works.md) · [All documentation](README.md)
