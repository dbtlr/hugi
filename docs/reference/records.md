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

| Stage | Information |
| --- | --- |
| Running | ID, repository, lane, status name, full matrix row, event, head SHA, tested merge for pull requests, start time, and [tool source](tools.md). |
| Finished | End time, verdict, reason, step numbers, names, outcomes, and log file names. A run without a verdict records the cause. |
| Optional | `leakedVm` names a VM that cleanup left behind. `host` describes load. `hostWait` describes a [wait for a quiet host](#host-wait). Older records can omit these fields and `tools`. |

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

```text
interrupted during step 5 "Test"
the guest agent stopped answering while the step ran (during step 5 "Test")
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
