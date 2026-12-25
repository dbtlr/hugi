# Comparison report

The [comparison command](../guides/compare.md) reads GitHub through the App.
It stores no report data, takes no clone lock, and writes only its own log records.

| Option | Meaning |
| --- | --- |
| `--since` | Start at midnight UTC on `YYYY-MM-DD` or at an ISO 8601 UTC time ending in `Z`. Default is 14 days ago. |
| `--format` | `table` by default. `json` includes every entry. `jsonl` puts the same JSON on one line. |
| `--config` | Path to the [host configuration](configuration.md). |

## Commits and entries

The window includes default branch commits since the start and the heads
of hosted `pull_request` runs created since the start. A pull request without
a hosted run in that window can be absent even if Hugi posted a status.
GitHub returns at most 1,000 runs per query. Hugi checks the first page for
truncation and splits the time range until the listing fits.

Each entry uses the latest [lane status](statuses.md) from the Hugi App for
one context on one commit. Context matching follows the poller. Other writers
and the bare `hugi` declaration status do not count. If both kinds exist, the
lane statuses still count.

A `success` means pass. A `failure` means fail. A `pending` or `error` means no
verdict. Hugi posts `error` for a [canceled run](statuses.md#canceled-runs). A merge ID
in the description marks a pull request. Otherwise the entry represents a default
branch push.

A `pending` status with neither a run ID nor a merge ID is of a lane that has not
started. It names no tested commit. Its entry represents a pull request if the commit is the
head of a hosted `pull_request` run that the comparison lists, or is not among the
default branch commits that it lists. Otherwise it represents a push.

### Lanes that ran again

A lane can have several final statuses on one commit, because someone
[ran it again](controls.md#run-again). The entry keeps the latest, and lists the earlier
`success`, `failure`, and `error` statuses with their run IDs as `earlier`, newest first.
A status with the run ID of a newer one is the same run, posted twice, and is not listed.
The class comes from the latest alone. The counts have a column, `ran again`, for the
entries with an earlier status.

## Pairing with hosted jobs

1. Hugi reads the declaration and workflows through GitHub's contents API.
   For a push, it reads the commit itself. For a pull request, it first looks
   up the tested merge by its 12-character prefix. It never substitutes the head.
   A missing file counts as absent. A failed read stops the report.
2. Hugi selects runs of the same workflow and event at the same head.
   For pushes, only the default branch counts. A tag at that commit does not count.
3. Hugi pools all attempts, including runs after a reopen. It orders them by
   creation time, run ID, then attempt. A later attempt can repeat an earlier
   job from the same run. Hugi drops that copy if the name, runner (or absence
   of a runner), and end time match. A skipped copy can have a new start time.
4. Hugi matches the hosted job name for the lane's matrix row.

The hosted name comes from `name` or, by default, the job ID. Hugi expands
expressions for the row. If the name omits the `matrix` context, GitHub appends
the row values in parentheses, separated by commas, in workflow key order.
Booleans appear as `true` or `false`. Extra values from `include` count only
when the entry creates a new row. For example, `hugi / node_macos` can match
`node / macos-latest`.

If a job condition skips a whole matrix, GitHub records one skipped job
without the row values. Hugi accepts that name for each lane if the name
omits the matrix context. Otherwise GitHub can leave expressions unexpanded
in different forms. Hugi cannot pair that skip.

## Classification order

The first matching rule decides the entry. A reason in the second column
belongs to `not_comparable` unless the row gives a class.

| Order | Reason or class | Condition |
| --- | --- | --- |
| 1 | `hugi_no_verdict` | Hugi's status is `pending` or `error`. |
| 2 | `tested_merge_gone` | GitHub no longer serves the tested merge. |
| 3 | `shared_head` | Several pull requests match hosted head branches at the commit. |
| 4 | `lane_not_declared` | The files do not declare the lane. This includes a missing or refused declaration and a missing workflow. |
| 5 | `promoted` | The job lives in a Hugi workflow. |
| 6 | `hosted_name_ambiguous` | One attempt contains multiple jobs with the hosted name. |
| 7 | `agrees`, `hugi_fails`, or `hugi_passes` | The first matching job with `success`, `failure`, or `timed_out` decides the hosted result. A timeout counts as a failure. Later outcomes stay visible. |
| 8 | `selection_differs` | A matching job was skipped. Declared lanes have no upstream jobs, so the job condition matters. |
| 9 | `hosted_unfinished` | A hosted run or matching job is unfinished. |
| 10 | `no_hosted_run` | No run matched. GitHub may have skipped the event or deleted the run. |
| 11 | `hosted_cancelled` | A matching job was canceled, or no run has jobs and at least one run was canceled. |
| 12 | `hosted_name_missing` | Runs have jobs but none has the expected name. |
| 13 | `hosted_other` | Any remaining case, including `neutral`, `action_required`, or a completed run with no jobs. |

For rule 3, Hugi checks the pull requests GitHub lists for the commit against
the head branches of hosted pull request runs there. Two bases for one branch
can share a head. Hugi posts one status, so it cannot identify the matching
merge. GitHub can omit a pull request closed without a merge.
For rule 11, a job without a runner has no steps and a zero or absent `runner_id`.

## Evidence and output order

For each pull request disagreement, Hugi reads up to the first 64 MiB of the
hosted job log. It takes the full SHA printed by the first checkout step after
the following command.

```sh
git log -1 --format=%H
```

Before checkout v4.2.0 the log shows `--format='%H'`. Hugi compares the SHA
with the 12-character merge prefix. It labels a merge only when the
`HEAD is now at` line says `Merge <head SHA> into <base SHA>`.
A head checkout shows the head. An unavailable log or missing checkout
in that range gives `unknown`. Agreements skip this extra request.

The table sorts counts by status name and groups incomparable entries by
reason. The detail groups appear in this order.

```text
hugi_passes
hugi_fails
selection_differs
no_hosted_run
hosted_name_ambiguous
hosted_name_missing
hosted_other
ran_again
```

`ran_again` holds the agreements that an earlier verdict of the lane contradicts, such as
a failure before the pass. In the other groups, an entry with earlier statuses shows them.

Within a group, the newest Hugi status comes first, then the status name
and commit. Each entry shows the commit, event, source revision, Hugi state,
run ID and Details link when present, and the hosted job URL or other deciding
jobs and runs. A pull request uses its number when available, then its head
branch, then `unknown`. Disagreements include both tested commits.

JSON adds the window start and report time. It includes counts and every
entry with its class, reason if applicable, and evidence. The listed groups
come first. The rest sort by status name, newest status first, then commit.

## Request budget

The report shares the installation's hourly limit with the [coordinator](coordinator.md).
The cost includes one request for each commit's statuses and each listing page.
Hugi shares file and merge reads across entries at the same commit.
It lists workflow runs once per commit and event. It also reads each matching
run's jobs, related pull requests, and one log per pull request disagreement.
A busy 14-day window can cost 2,000 to 3,000 requests.

Before each request, Hugi reserves enough for polls until GitHub's latest
reset time, plus 500 requests. Each poll costs four requests per enrolled
repository on the installation and two per admitted open pull request.
Hugi counts these pull requests at startup and every `poll_interval`.
It updates the reserve after each count and when the reset time changes.

The 500 extra requests cover runs and new pull requests between counts or
after the report ends. In the busiest hour of the original service logs,
13 runs used about 40 requests in addition to polling. A burst of short
runs or new pull requests can exhaust the margin.

Hugi stops before it would go below the reserve and prints the reset time.
A shorter window reduces the cost. Each invocation starts from scratch.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Complete report, even if the verdicts disagree. |
| 1 | No report. Check the configuration, App installation, permissions, read errors, or reserve. A truncated commit listing of runs or an indivisible time window also stops the report. |
| 2 | Missing or malformed repository, invalid or future start time, unknown format, or unknown option. |

Hugi never prints a partial report. [Interpret a comparison](../guides/compare.md#read-the-evidence).
