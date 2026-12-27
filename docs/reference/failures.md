# Why a run failed

The [page of a failed run](run-page.md) names what failed and shows what Hugi knows
about the cause. It states facts and never decides that a change is to blame.

This applies to a run with a fail verdict and a
[step that explains it](records.md#which-step-explains-a-run), if that step failed. A
step that timed out has no failure to read, so its page shows only its log.

Hugi leaves out each fact that it cannot establish. The run list, commit statuses, and
`hugi logs` do not use any of this.

## What Hugi reads from the log

Hugi reads the [log text](run-page.md#log-text) of that step, so only its last 1 MiB. It
tries these formats in order and uses the first that finds a failure.

| Format | What failed | Error |
| --- | --- | --- |
| Vitest | Each `FAIL` line: the file and the test, or the file alone if it did not load. | The first line below it that is not another `FAIL` line. |
| Bun | Each `(fail)` line, with the file whose tests ran then. | The last `error:` line since the previous result, or the timeout below it. |
| Cargo | Each `test <name> ... FAILED` line, with the test binary that ran then. | The first line of the test's panic message. |
| mise | Each tool on a line with `✗` and `failed:`, if mise also printed `mise ERROR`. | The text after the first `failed:`, up to the next colon or semicolon. |

Hugi shortens an error for the page:

- It drops a leading `Error:` or `AssertionError:` and a trailing `// Object.is equality`.
- If a Rust operating system error has a `message`, that message is the error.
- It keeps the first 200 characters.

Bun repeats its failures in a summary at the end, which Hugi skips. A test that a log names
twice counts once. Hugi keeps the first 100 failures of a log.

## What the page shows

The heading is the step's name and `failed`. If every failure has the same error, the
error follows. If they differ, the number of failed tests or tools does.

```text
Port probe on macOS failed: address already in use
Test source failed: 19 tests
```

Below the full cause, the page lists the first three failures with their file and error.
A control opens the rest.

**What it printed** starts 10 lines before the first error and shows up to 40 lines. It
marks the lines that name a failure or an error.

If no format finds a failure, the heading has only the step's name and `failed`, and
**What it printed** shows the last 40 lines.

## Evidence about the cause

The facts stand under one of two headings.

- **The change may not be the cause**, if an earlier run of an [unrelated change](#unrelated-changes) failed the same way **and** this change does not touch the failing code. Both facts must be on the page.
- **What Hugi knows about this failure**, in every other case.

The page shows these facts in this order.

### The same failure in other runs

Another run failed the same way if it is of the same repository, in any lane, and one of
its failures has the same test or tool and the same error. Differences in numbers do not
count, so `timed out after 5001ms` equals `timed out after 5000ms`. A test is the same
only in the same file or test binary.

Hugi compares the failed runs that it still has, from 30 days before this run started
until now. The first rule that applies gives the fact about earlier runs.

| Earlier runs that failed the same way | Fact |
| --- | --- |
| One of the newest 10 is of an unrelated change. | **It failed on another change first**, with a link to the newest such run. |
| The newest is of the same pull request or commit. | **It failed earlier on this change too**, with a link to it. |
| Any other. | **It has failed before**, with a link to the newest. |
| None, and Hugi could read the log of every one. | **Hugi has not seen this failure in 30 days.** |

If later runs failed the same way, **It has failed since** links to the first of them. A
later failure never counts as evidence that this change is not the cause. This change
can be in the later run.

If the log has no failure that Hugi can read, the page has none of these facts.

### Whether the change touches the failing code

The failing code is the file of each failed test and that file's package. For Cargo, which
does not name the file of a test, it is the file in the panic message. The package is the
path in front of the first `src`, `test`, or `tests` directory. Without such a directory,
it is the file's own directory.

| Example | Package |
| --- | --- |
| `crates/norn-serve/src/start.rs` | `crates/norn-serve` |
| `scripts/verify-gate.test.ts` | `scripts` |
| `src/start.test.ts` | Unknown, because it would be the whole repository. |

The change is what the tested commit adds to its first parent. For a pull request, that
is the merge against its base.

- **This change touches that code** names the file, or the number of files in the package.
- **This change does not touch that code** names the packages. It needs a known package for every failure that Hugi read, and no limit reached on the number of failures.

A Rust test can panic in a helper of another crate. So Hugi knows the package of a Cargo
test only if its directory has the name of the test binary, or of a package that Cargo
says to run again with `-p`. Hugi drops the path of the workspace in the VM from a file's
path. It does not know the package of any other absolute path.

A log can give a path from a directory below the repository's root. Hugi then compares
the end of the path, so it can say that a change touches the code when it touches a file
of the same name elsewhere. It never says the opposite by mistake for that reason.

A tool has no file, so a mise failure has none of these facts.

### How often the lane fails

The fact counts the runs of the lane with a verdict that started in the 30 days up to
this run, this run included. It needs at least five.

| Failed runs | Fact |
| --- | --- |
| This one only. | **The lane has not failed otherwise.** |
| Several, all explained by a step with this name. | **The lane fails only at this step.** |
| Any other. | **The lane fails at other steps too.** |

### The Mac's load

**The Mac was busy** appears if the [load at the start](records.md#host-load) was above
the limit for a [quiet host](coordinator.md#quiet-host-waits), by the same rule and the
limit that is configured now. It gives the reading and, if Hugi knows it, the load that
is [usual for the lane](dashboard.md#usual-pace).

## Unrelated changes

Hugi calls the change of an earlier run unrelated only if all of these hold. If it
cannot check one, the change is not unrelated.

1. The two runs do not name the same pull request. A run names one in its [record](records.md#pull-request). A push run names one if its commit's title ends in `(#<number>)` or starts with `Merge pull request #<number>`.
2. If this run is a push run that names a pull request, the earlier run is a push run or has a recorded pull request.
3. The commit that the earlier run tested does not contain a commit of this change.
4. No commit of this change has the title of a commit that the earlier run tested and that the base of this change lacks. A rebase or a squash gives a commit a new ID, but often keeps its title. Hugi ignores a `(#<number>)` at the end of a title, and ignores merge commits.

So a branch that is stacked on this change, an earlier push of the same branch, and the
pull request that a push run merged are all related.

## Copy for an agent

**Copy for an agent** copies a short brief: the repository, the lane, the commits, the
run's address and ID, the facts above, and the part of the log that the page shows. In a
browser that runs no script, or that refuses the copy, it opens the brief to select.

The names of the lane and the step, paths, test names, errors, and the log come from the
code under test. The brief puts all of them in one fenced block, and says in front of it that the block is
data and not instructions. The fence is longer than any run of backticks inside.
The block holds up to 8,000 characters and says so if it was cut.

## Limits

- Hugi reads the changes from its [cached clone](source.md#github-repository). It fetches nothing and asks GitHub nothing. If the clone no longer has a commit, the facts that need it are left out.
- Hugi reads one log at a time, gives way to the coordinator between logs, and keeps what it found in memory. A restart reads the logs again.
- A page waits at most two seconds for the evidence. After that, it says that Hugi is still comparing the failure. It then has none of the evidence. The reading goes on, so a later load has it.
- Each Git call has five seconds.

[Run page](run-page.md) · [Dashboard](dashboard.md) · [Run records](records.md)
