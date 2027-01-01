# Run records

A run ID is a directory name with a UTC timestamp, a short commit ID, and a
random suffix. Hugi stores [step logs](../guides/logs.md) and the run record
under `$XDG_STATE_HOME/hugi/runs`. This example uses the default location.

```text
~/.local/state/hugi/runs/
`-- 2026-11-19T233200Z-abcdef123-Xy7Kq2/
    |-- run.json                 Run state and step outcomes
    |-- 00-tool-environment.log  Hugi's tool setup
    `-- 01-test.log              First workflow step
```

## Record contents

Hugi writes a `running` record before boot. It replaces that record with
a `finished` record when the run ends. Each write is atomic. A source,
workflow, or tool resolution error before this stage leaves no record.
Hugi does not write to the record in between, so a `running` record has no steps.
The [live page](run-page.md#live-run) gets them, and the load at the start, from the
coordinator's memory.

| Stage | Information |
| --- | --- |
| Running | ID, repository, lane, status name, full matrix row, event, head SHA, tested merge and [pull request](#pull-request) for pull requests, start time, [tool source](tools.md), and `hugiVersion`, the version of Hugi that ran the lane. |
| Finished | End time, verdict, reason, step numbers, names, outcomes, [times](#step-times), and log file names. A run without a verdict records the cause. |
| Optional | `cancel` says that someone asked to [cancel](#cancel) the run, and `again` that someone asked [for it](#run-again). `image` names the [image](#image) that the run cloned. `leakedVm` names a VM that cleanup left behind. `host` describes load. `hostWait` describes a [wait for a quiet host](#host-wait). Older records can omit these fields, `tools`, `hugiVersion`, `pullRequest`, and step times. |

Times use ISO 8601 UTC in the form from `Date.prototype.toISOString`.
Step logs use `NN-<slug>.log`. A reader refuses invalid times or names,
a record with another run's ID, symbolic links, and nonregular files.
A directory without `run.json` is an orphan. A refused record causes a
read error and ages like an orphan.

## Which step explains a run?

The first failure or timeout that `continue-on-error` did not allow explains
the run. If there is none, Hugi checks whether `detail` identifies the last
step that ran by number and name. An interruption, a VM failure, or a
command file read error can identify a step that exited successfully.
An exit status that Hugi cannot read identifies a step that may still run.

```text
interrupted during step 5 "Test"
canceled during step 5 "Test"
the guest agent stopped answering while the step ran (during step 5 "Test")
the exit status of the step could not be read (during step 5 "Test")
```

[Steps with `always()`](workflows.md#after-the-job-timeout) can fail after a
job timeout. If `detail` says that the job timed out during a step, Hugi
ignores later failures. If no step up to that one failed, that step explains
the run, even if it exited successfully. A job timeout that passes while Hugi
reads a finished step's command files or copies its log names that step.

**Install tools** and **Tool environment** both use step 0, in that order.
Hugi records **Tool environment** even when it succeeds.
**Install tools from mise config** runs after checkout but takes the number
after the highest planned step. Workflow steps keep their numbers.

## Step times

A step that ran has `startedAt` and `endedAt`. A step that was skipped, or
resolved before the run, has neither.

Hugi reads the wall clock once, when the VM run begins, and measures every step
from there on a clock that never steps back. A change to the Mac's clock during
a run cannot make a step end before it starts. `endedAt` is when Hugi saw that
the step itself had ended, which can be after it did. Other processes that the
step started can keep running after `endedAt`. If Hugi loses contact with the
VM, cannot read a step's exit status, or cannot confirm that it stopped a step,
`endedAt` is when Hugi stopped waiting, and the step itself can have continued. `endedAt` leaves out the time
Hugi then takes to copy the log.

Between the run's `startedAt` and its first step, Hugi reads the lane, resolves
its tools, and samples the host. It then clones and boots the VM and fetches
the source.

## Pull request

A pull request run has `pullRequest`. A push run does not.

| Field | Meaning |
| --- | --- |
| `number` | The pull request's number. |
| `headRef`, `baseRef` | The names of its head and base branches. |
| `title` | Its title when the run started. |
| `author` | The GitHub login that opened it. |

The values come from the answer that names the tested merge, so they cost no
extra request. Hugi omits `title` or `author` when GitHub's answer lacks it.

## Image

`image` names the [golden image](../guides/image.md) that the run cloned.

| Field | Meaning |
| --- | --- |
| `name` | The Tart image, such as `hugi-golden`. |
| `builtAt` | UTC time of the last write to the image's disk. A build ends with that write. |

Hugi reads `builtAt` from the clone, before it boots. A clone or a rename keeps
the time, and a rebuild changes it. Booting the image itself changes it too.
If Hugi cannot read the time, it warns and omits `builtAt`. A run that ends
before the clone finishes has no `image`.

## Host load

Hugi samples `host.start` just before cloning and `host.end` after teardown.

| Field | Meaning |
| --- | --- |
| `takenAt` | UTC time of the sample. |
| `loadAverage` | `m1`, `m5`, and `m15` give the 1, 5, and 15 minute load averages. |
| `memoryPressure` | `normal`, `warning`, `critical`, or another kernel level as a number. |
| `swapUsedBytes` | Bytes of swap in use. |
| `runningVms` | Running Tart VMs. The current VM can count at the end only if cleanup left it running. |

The sample uses sysctl and Tart. Each read has a five-second deadline.
A sample takes at most 12 seconds. Hugi warns about missing readings and
omits empty samples. Sampling does not change the verdict.

## Cancel

A run that someone asked to [cancel](controls.md#cancel) has `cancel`.

| Field | Meaning |
| --- | --- |
| `askedAt` | UTC time of the first request. |
| `browser` | `id` and `name` of the [paired browser](pairing.md#paired-browsers) that asked. |

With the reason `canceled`, the run stopped because of the request and has no verdict.
`detail` names the step that ran, as for an interruption. If the steps were already over
without a verdict, `detail` keeps that cause. With another reason, the run ended first.

```text
canceled; the run ended without a verdict: the guest agent stopped answering while the step ran (during step 5 "Test")
```

## Run again

A run has `again` if someone asked to [run its lane again](controls.md#run-again). It has
the same fields as `cancel`. It is absent if the service restarted between the request
and the run.

## Host wait

The coordinator writes `hostWait` in the `running` and `finished` records of a
run that a [quiet-host wait](coordinator.md#quiet-host-waits) touched. Other
records omit it, as do records of `hugi run`.

| Field | Meaning |
| --- | --- |
| `waitedSeconds` | Whole seconds the host held this lane, without the time it waited behind another run. If an earlier start of the lane left no record, its wait counts too. 0 for a lane that starts on a saturated host when `quiet_host.max_wait` is 0. |
| `startedSaturated` | `true` if the lane started at its cap, on a host that was still saturated. |

`hugi logs` shows both on the `wait:` line, beside the `host:` line.

## Retention

After a finished record, Hugi applies the [configured limits](configuration.md)
to real run directories directly under the runs directory. Links and unrelated names do not count toward the size. The newest record
counts, but Hugi never deletes the run it just wrote.

1. Delete finished runs older than `runs.max_age_days` by end time.
   Age running records by start time and orphans by directory modification time.
2. If the total still exceeds `runs.max_size_gb`, remove the oldest eligible
   runs first. Finished runs and orphans untouched for an hour qualify.
   Running records count toward size but never qualify for size removal.

Without a configuration file, a manual run uses defaults. If the file exists
but Hugi cannot validate it, Hugi warns and skips retention.
