# Why a run failed

The [page of a failed run](run-page.md) names what failed and shows what Hugi knows
about the cause. It states facts and never decides that a change is to blame.

This applies to a run with a fail verdict and a
[step that explains it](records.md#which-step-explains-a-run), if that step failed or
timed out. Hugi leaves out each fact that it cannot establish. The run list, commit
statuses, and `hugi logs` do not use any of this.

## What Hugi reads from the log

Hugi reads the [log text](run-page.md#log-text) of that step, so only its last 1 MiB. It
tries these formats in order and uses the first that finds a failure. If a later format
finds one too, two runners failed, and Hugi did not read every failure.

| Format | What failed | Error |
| --- | --- | --- |
| Vitest | Each `FAIL` line below the `Failed Tests` or `Failed Suites` heading: the file and the test, or the file alone if it did not load. | The first line below it that is neither blank nor another `FAIL` line. |
| Bun | Each `(fail)` line, with the file whose tests ran then. | The timeout on the line below it. Without one, the last line that starts with `error:` since the previous result, or since that run of Bun began. |
| Cargo | Each `test <name> ... FAILED` line, with the test binary that ran then. The hash that Cargo adds to the binary's name does not count. | The first line of the test's panic message. |
| mise | Each tool on a line with `✗` and `failed:`, if mise also printed `mise ERROR`. | The text after the first `failed:`. The page shows it up to the next colon or semicolon. |

Bun repeats its failures in a summary at the end, which Hugi skips. A test that a log names
twice counts once. Hugi keeps the first 100 failures of a log. A failure can have no error, such as
a Rust test that returns `Err`.

Hugi did not read every failure in these cases either. In some of them, no test failed.

- In Bun, a file did not load, or Bun stopped before its closing `Ran <number> tests` line.
- In Vitest, there was an unhandled error.
- In Cargo, a test binary ended without a `test result` line, as when a test aborts it. A binary with a harness of its own can always do so.
- The step timed out, and whatever ran then is not in the log.
- A test failed with more than one error. For Vitest and Cargo, Hugi keeps the first, and for Bun the last. In Bun, it notices only errors that start with `error:`. A test that timed out has that one error.
- Cargo says to run a binary again, but no line names a failed test, as with `--quiet`.
- A line that names a failure has more than 2,000 characters. Hugi reads the name only up to there.

Hugi cannot notice what else broke in the step, such as a compiler that ran beside the tests.
The facts and headings below do not account for it.

Hugi shortens an error for the page:

- It drops a leading `error:`, `Error:`, or `AssertionError:` and a trailing `// Object.is equality`.
- If a Rust operating system error has a `message`, that message is the error.
- It drops a full stop at the end and keeps the first 200 characters.

## What the page shows

The heading is the step's name and `failed` or `timed out`. If the step failed, Hugi
[read every failure](#what-hugi-reads-from-the-log), and all have the same error, the error follows, with its first word in lowercase if only
its first letter is a capital. In any other case, the number of failed
tests or tools follows, but not for a single failure if Hugi read every one.

```text
Port probe on macOS failed: address already in use
Test source failed: 19 tests
```

Below the full cause, the page lists the first three failures, each with its test or tool,
its file, and its error. A control with the total number opens the rest. If Hugi did
not [read every failure](#what-hugi-reads-from-the-log), each number is `at least` that many. That
includes a log that was cut, and one with 100 failures.

**What it printed** starts 10 lines before the first error, or before the first line that
names a failure if there is no error. It shows up to 40 lines, and marks the lines that
name a failure or an error.

If no format finds a failure, the heading has no error or number, and **What it printed**
shows the last 40 lines.

## Evidence about the cause

The facts stand under one of two headings.

- **The change may not be the cause**, if unrelated changes [explain every failure](#failures-that-are-explained), this change does not touch the failing code, **and** no other step failed or timed out, unless `continue-on-error` allowed it.
- **What Hugi knows about this failure**, in every other case.

The page shows the facts in the order of the sections below.

### The same failure in other runs

Another run of the same repository, in any lane, failed the same way if one of its
failures has the same test or tool **and** the same error.

- A test is the same only in the same file. A Cargo test is the same only in the same test binary, with the same package if Cargo names it.
- An error is the same only if its whole message is, with the values it compared: every line up to the stack trace, the location, or the note below it.
- A number that measures a time does not count, so `timed out after 5001ms` equals `timed out after 5000ms`. Every other number counts.
- A failure without an error never has the same error as another.
- For mise, the message is all of the text after the first `failed:`.

Hugi compares the failed runs that it still has. It starts 30 days before this run
started, and orders runs by when they started. These facts are about earlier runs. All that apply are shown.

| Fact | When |
| --- | --- |
| **It failed on another change first.** | One of the newest 10 that failed the same way is of an unrelated change. There are no more than those 10, all of them are of unrelated changes, and Hugi [read every failure](#what-hugi-reads-from-the-log) of every earlier failed run. |
| **It also failed on another change.** | One of those 10 is of an unrelated change, but this change can have failed this way before it. |
| **It failed earlier on this change too.** | One that failed the same way names the same pull request, or has the same head commit. |
| **It has failed before.** | Some failed the same way, but none of the facts above applies. |
| **The same test failed before, with another error.** | None failed the same way, but one has a failure with the same test or tool. If Hugi could not read both errors, the fact does not say `with another error`. |
| **The same error appeared before, in another test.** | None failed the same way or has the same test or tool, but one has a failure with the same error. |
| **This failure is new to Hugi.** | None of the facts above applies, and Hugi read every failure of this run and of every earlier failed run. The fact gives the date from which Hugi has runs of the repository, or 30 days. |

Each fact about another run names its change and when it started, and links to the newest such run.
It counts only the failures of that run, so it can count fewer than unrelated changes explain together.
The change is its pull request, or its head commit if the run names none. If not all
failures of this run match, or Hugi did not read every one, the fact says how many match and names the first.

An earlier log in which no format finds a failure, and that shows no break that Hugi knows of, does
not stop **first** or **new**.

If later runs failed the same way, **It has failed since** links to the first of them that is of another change, or to the first if none is. A
later failure never counts as evidence that this change is not the cause. This change
can be in the later run.

If the log has no failure that Hugi can read, the page has none of these facts.

Below the facts, the page links to the [problems](problems.md) that the run belongs to, if they have other runs.

### Failures that are explained

Unrelated changes explain a failure if it failed the same way in an earlier run of an
[unrelated change](#unrelated-changes). They also explain a failure that has the same error as
one of those. Two Rust errors are the same for this if the operating system gave the
same message, whatever the test says around it.

General errors do not explain another failure, because many causes share them, and no other failure explains them. These are errors
whose message says `timed out`, `timedout`, `timeout`, `time-out`, `ENOENT`, or `No such file or directory`, in any case. A test that failed with one must
itself have failed the same way before.

So one known failure cannot clear a change that broke other tests. Hugi looks at the newest
10 runs that failed the same way.

### Whether the change touches the failing code

The failing code is the file of each failed test and that file's package. For Cargo, which
does not name the file of a test, it is the file in the panic message. The package is the
path in front of the first `src`, `test`, or `tests` directory.

| Example | Package |
| --- | --- |
| `crates/norn-serve/src/start.rs` | `crates/norn-serve` |
| `src/start.test.ts` | Unknown, because it would be the whole repository. |
| `packages/host/e2e/start.test.ts` | Unknown, because no such directory marks where the package starts. |

A Rust test can panic in a helper of another crate. So Hugi knows the package of a Cargo
test only if its directory has the name of the package that Cargo says to run again with
`-p` for that binary. If Cargo names none, as when it runs inside one crate's directory, Hugi does not know the package. Hugi drops the
path of the workspace in the VM from a file's path. It does not know the package of any other
absolute path.

- **This change touches that code** names the file, or the number of files in the package.
- **This change does not touch that code** names the packages. Hugi must know [the whole change](#this-change) and the package of every failure. It must also have [read every failure](#what-hugi-reads-from-the-log).

A log can give a path from a directory below the repository's root. So a changed file is
the failing file if its path ends with that file's path. It is in the package if the
package's path is a part of its path, as whole directories at any depth. Hugi can
therefore say that a change touches the code when it touches a directory of the same name
elsewhere. It never says the opposite by mistake for that reason.

A tool has no file, so a mise failure has none of these facts.

### How often the lane fails

The fact counts the runs of the lane with a verdict that started in the 30 days up to
this run, this run included. It needs at least five. It gives the number of failed runs, the number of
runs, and the period. The period is shorter if Hugi has no older runs of the repository.

| Failed runs | Fact |
| --- | --- |
| This one only. | **Up to this run, the lane had not failed otherwise.** |
| Several, all explained by a step with this name, and no other step failed those runs. | **Up to this run, the lane failed only at this step.** |
| Any other. | **Up to this run, the lane also failed in other ways.** |

### The Mac's load

If Hugi knows them, the page gives the [load at the start](records.md#host-load) and the
load that is [usual for the lane](dashboard.md#usual-pace). The fact is **The Mac was busy**
if the host was not [quiet](coordinator.md#quiet-host-waits) at the start, by the same rule and the
limit that is configured now. That fact needs no usual load, and gives the memory pressure if it
was above normal.

## This change

| Run | The change |
| --- | --- |
| Pull request | What the tested merge adds to its first parent, the base. |
| Push of a merge commit with a title that starts with `Merge pull request #<number>` | What the commit adds to its first parent. |
| Push of a commit with one parent and a title that ends in `(#<number>)`, as a squash merge leaves it | What the commit adds to its first parent, with the commits of the newest run that records that pull request. Hugi does not know the whole change without such a run, if the pull request landed with other files than that run tested, or if the base also changed one of its files since. Only what the commit adds counts then. Hugi cannot notice a last push that changed only titles. |
| Any other push | Hugi does not know the whole change. A rebase merge puts several commits on the branch, and only the last one is tested. In a merge of `main` into a branch, the first parent is the branch itself. |

If Hugi does not know the whole change, it calls no other change unrelated. It can still say that
the tested commit touches the failing code.

## Unrelated changes

Hugi calls the change of an earlier run unrelated only if all of these hold. If it
cannot check one, the change is not unrelated.

1. Hugi knows the whole of this change.
2. The two runs do not name the same pull request. A run names one in its [record](records.md#pull-request). A push run names one if its commit's title ends in `(#<number>)` or starts with `Merge pull request #<number>`.
3. If this run is a push run, the earlier run is a push run too or has a recorded pull request.
4. The commit that the earlier run tested does not contain a commit of this change.
5. No commit of this change has the title of a commit that the earlier run tested and that the base of this change lacks. A rebase or a squash gives a commit a new ID, but often keeps its title. Hugi ignores a `(#<number>)` at the end of a title, and ignores merge commits.

So these are not unrelated: a branch that is stacked on this change, an earlier push of the same
branch, and the pull request that a push run merged.

## Copy for an agent

**Copy for an agent** stands beside **Run again**. It copies a short brief: the repository, the lane, the commits, the
run's address and ID, the facts above, and the part of the log that the page shows. In a
browser that runs no script, or that refuses the copy, it opens the brief to select.

Hugi's own words, the repository, the run's address and ID, commit IDs, and pull request numbers stand
in front of a fenced block. Every other value stands inside it, because it comes from the code under
test or from a pull request: the names of the lane, the step, tests, and tools, and all
titles, paths, errors, and log text. The facts stand inside it too, because they quote such values. The brief says in front of the block that it is
data and not instructions. The block holds up to 8,000 characters and says so if it was cut. The
fence is longer than any run of backticks inside.

## Limits

- Hugi reads the changes from its [cached clone](source.md#github-repository). It fetches nothing and asks GitHub nothing. If the clone no longer has a commit, the facts that need it are left out.
- Hugi reads one log at a time, gives way to the coordinator between logs, and keeps what it found in memory. A restart reads the logs again.
- A page waits at most two seconds for the evidence. After that, it says that Hugi is still comparing the failure. It then has none of the evidence. The reading goes on, so a later load has it.
- Each Git call has five seconds.

[Problems](problems.md) · [Run page](run-page.md) · [Dashboard](dashboard.md) · [Run records](records.md)
