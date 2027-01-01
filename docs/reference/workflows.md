# Workflow syntax

Hugi validates the workflow before reading a job. An unknown top-level key,
a job with neither `runs-on` nor `uses`, a dependency cycle, or duplicate
step IDs can fail every lane in the file. A selected job with an unsupported
key fails its lane. See [supported actions](../supported-actions.md) for `uses`.

## Runner labels

Hugi accepts one Apple silicon label. It ignores case and accepts the
`-xlarge` suffix on each of these labels.

- `macos-latest`
- `macos-14`
- `macos-15`
- `macos-26`

All four use the [macOS 15 golden image](../guides/image.md).
Multiple labels, Intel labels, Linux, self-hosted runners, and unknown labels fail.

## Accepted keys

| Scope | Keys |
| --- | --- |
| Job | `concurrency`, `defaults`, `env`, `if`, `name`, `needs`, `outputs`, `permissions`, `runs-on`, `steps`, `strategy`, `timeout-minutes` |
| `strategy` | `fail-fast`, `matrix`, `max-parallel` |
| `defaults` | Only `run`, with `shell` and `working-directory`. Workflow defaults cannot contain expressions. |
| All steps | `continue-on-error`, `env`, `id`, `if`, `name`, `timeout-minutes`, and exactly one of `run` and `uses` |
| Command step | Also `shell` and `working-directory` |
| Action step | Also `with` |

Hugi ignores job `concurrency`, `outputs`, and `permissions`.
Only [manual runs](run.md) can supply upstream outputs for `needs`.
Unsupported job keys include `container`, `services`, `environment`, `uses`,
`with`, `secrets`, and job-level `continue-on-error`.
A YAML merge key (`<<`) in the job, workflow environment, or workflow
defaults fails the read.

## Conditions and environment

- A job condition can read `github` and `needs`. Other contexts such as `matrix`, `inputs`, and `vars` are unavailable. A false condition excludes the lane.
- Workflow `env` cannot read `env`, `job`, `matrix`, `needs`, `runner`, `steps`, or `strategy`.
- Job `env` cannot read `env`, `job`, `runner`, or `steps`.
- Step expressions cannot read `env.*`. Earlier steps can change the environment through command files. Expressions that read step outputs are unsupported.

## Shells

| Setting | Invocation |
| --- | --- |
| No shell at step or defaults level | `bash -e {0}` without `pipefail` |
| `shell: bash` | `bash --noprofile --norc -eo pipefail {0}` |
| `shell: sh` | `sh -e {0}` |

Other shells fail. The placeholder `{0}` represents the script file.

## Exit status

Hugi asks the VM once a second for the exit status of a running `run` step.
Only a whole number from 0 to 255 is an exit status.

- If Hugi reads other text, it logs a warning and asks again. The text says nothing about the step, so it does not fail the lane.
- If three requests in a row get other text or no answer, the run ends with no verdict. Hugi skips every remaining step, including steps with `always()`. After a [job timeout](#after-the-job-timeout), the run still fails with reason `timeout`.

The warning quotes up to 200 characters of the text. The run's record and its
GitHub status never contain the text.

What `tart` prints on stderr while Hugi reads a file from the VM is no part
of that file. Hugi logs it as a warning, unless an interrupt ended the read or a
dashboard read ended with its step.

Hugi logs the same text from the same file once. It logs other text in place of
an exit status at most ten times for each step, and stderr at most ten times for
each run. Reads for the dashboard's live output have their own limit of ten, and
Hugi logs the same text from them once for each run, whatever the step.

## Command files

Hugi reads `GITHUB_ENV`, `GITHUB_OUTPUT`, and `GITHUB_PATH` after a step
exits or times out. It drops a leading UTF-8 byte order mark.
Valid entries before an error still apply.

- Environment and output lines end at `\n`. A line that starts with `=` fails with `Value cannot be null. (Parameter 'name')`.
- A heredoc that ends on a value without a newline fails with `Invalid value. EOF marker missing new line.`
- Each attempt to set `NODE_OPTIONS` through `GITHUB_ENV` produces a logged refusal, regardless of case.
- Path lines end at `\r\n`, `\r`, or `\n`. Hugi skips empty lines and preserves whitespace. New directories precede the existing `PATH`.

## Timeouts

When its own timeout or the job timeout cuts a `run` step short, Hugi stops the
step's shell with the signals and waits of GitHub's runner.

1. Hugi sends SIGINT to the shell and waits up to 7.5 seconds.
2. If the shell is still running, Hugi sends SIGTERM to the shell and waits up to 2.5 seconds.
3. If the shell is still running, Hugi sends SIGKILL to the shell.

The sequence ends as soon as the shell exits. Every signal goes to the shell
alone. The step's other processes keep running, beside any later steps, until
Hugi deletes the VM. After the shell exits, Hugi reads the command files,
including what a trap in the shell wrote.

An interrupt of `hugi run` or a stop of the service uses a shorter sequence.
Hugi sends SIGTERM to the process group, then SIGKILL after 5 seconds.
It does not apply the step's command files. It skips every remaining step,
including steps with `always()`.

### After the job timeout

The run fails with reason `timeout`, whatever the later steps do. As on
GitHub, steps with `always()` still run, in order, for at most 5 minutes
after the job timeout. This also applies when the job timeout passes while
Hugi stops a step that reached its own timeout.

- An `always()` step that is running at the job timeout continues.
- An `always()` `run` or `jdx/mise-action` step keeps its own `timeout-minutes`. After that timeout stops it, the next `always()` step runs.
- Hugi skips remaining steps with no condition, `success()`, or `failure()`. It also skips a condition that is false for a canceled job, such as `!cancelled()`.
- When the 5 minutes end, Hugi stops the running step with the shorter sequence and records it as timed out. It skips every later step.

A job timeout during the source fetch runs no step and gives no verdict.

## Differences from GitHub

GitHub compares path entries using the current culture. It can treat two
paths as equal when they differ by a soft hyphen. Hugi keeps both.

When a step's other processes still hold its output open after the shell
exits, GitHub waits up to 5 seconds before it reads the command files. Hugi
reads them at once, so a later write counts on GitHub alone.

Hugi ignores `timeout-minutes` on an `actions/checkout` step. Only the job
timeout limits it, or the 5 minutes after the job timeout for an `always()`
checkout.

GitHub stops a timed-out `jdx/mise-action` step with the same signals as a
`run` step, so a tool install it started can run on. Hugi ends the step's
guest command, and the install with it.
