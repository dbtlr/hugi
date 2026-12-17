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

## Command files

Hugi reads `GITHUB_ENV`, `GITHUB_OUTPUT`, and `GITHUB_PATH` after a step
exits or times out. It drops a leading UTF-8 byte order mark.
Valid entries before an error still apply.

- Environment and output lines end at `\n`. A line that starts with `=` fails with `Value cannot be null. (Parameter 'name')`.
- A heredoc that ends on a value without a newline fails with `Invalid value. EOF marker missing new line.`
- Each attempt to set `NODE_OPTIONS` through `GITHUB_ENV` produces a logged refusal, regardless of case.
- Path lines end at `\r\n`, `\r`, or `\n`. Hugi skips empty lines and preserves whitespace. New directories precede the existing `PATH`.

## Differences from GitHub

GitHub compares path entries using the current culture. It can treat two
paths as equal when they differ by a soft hyphen. Hugi keeps both.

On step timeout, GitHub sends SIGINT to the shell and waits. Hugi sends
SIGTERM to the process group. A shell's INT trap can therefore write a
command file on GitHub alone.

After a job timeout, GitHub still runs steps with `always()`. Hugi skips
all remaining steps. Both fail the run.
