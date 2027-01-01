# Run one lane by hand

The manual command runs one job at a committed revision in a fresh VM.
It prints a verdict and log location. It does not post a GitHub status.
For a complete example, see [Run your first lane](../getting-started.md).

```sh
hugi run ./ main ci.yml:test
```

## Arguments

| Position | Example | Meaning |
| --- | --- | --- |
| Repository | `./` or `owner/name` | Local Git path or public GitHub repository. Local paths start with `./`, `../`, `/`, or `~`. |
| Revision | `main` | Branch, tag, short or full SHA, or a GitHub pull request. |
| Lane | `ci.yml:test` | Workflow path and job ID separated by a colon. A bare file name resolves under `.github/workflows/`. |

Hugi infers the ref name for a branch or tag. A tag implies `--ref-type tag`
unless overridden. A SHA requires `--ref-name`. If a branch and tag share
a name, supply the SHA, ref type, and ref name.

These examples use commits from the [timing experiment](../../spike/ci-timing/README.md).

```sh
# norn: push to main
hugi run dbtlr/norn-next 7e71dfe81 ci.yml:platform --ref-name main
```

## Select a matrix row

Repeat `--matrix` for every key in the complete row. The values must select
exactly one row. Strings ignore case. Values of different types compare
as numbers, like GitHub's `==`. A boolean also matches its exact lowercase
text. For example, `enabled=true` matches `true` but `enabled=TRUE` does not.

For a job with upstream dependencies, supply the outputs it reads with
`--needs`. Only a manual run accepts these dependencies.

```sh
hugi run dbtlr/loomcli 90f72d52b ci.yml:node_matrix --matrix os=macos-latest \
  --needs changes.outputs.code=true --ref-name main
hugi run dbtlr/loomcli 90f72d52b ci.yml:bun_matrix --matrix os=macos-latest \
  --needs changes.outputs.code=true --ref-name main
```

For a tag, specify the tag context. This historical example checks a build
without publishing its output.

```sh
hugi run dbtlr/mimir 810a1fb3f release.yml:build \
  --matrix os=macos-latest --matrix asset=mimir-darwin-arm64 \
  --ref-type tag --ref-name v0.29.0
```

## Check a pull request

Replace `42` with an open pull request number.

```sh
hugi run dbtlr/norn-next pull/42 ci.yml:platform
```

The `pull/<n>` form requires a GitHub repository and implies `--event pull_request`.
It excludes `--ref-name`, `--ref-type`, and `--event push`. Other revisions use
`push` and cannot specify `pull_request`. To select a branch named `pull/42`,
use its SHA and `--ref-name`.

Hugi makes one unauthenticated GitHub API request. The usual anonymous
limit is 60 per hour. Hugi fetches the head and merge refs. It checks that
the pull request is open and mergeable, both refs match GitHub's response,
and the merge's second parent is the head.

The guest sees `GITHUB_REF=refs/pull/<n>/merge` and `GITHUB_REF_NAME=<n>/merge`.
The branch names appear in `GITHUB_HEAD_REF` and `GITHUB_BASE_REF`.
The report's `sha` names the tested merge. The `pullRequest` object carries
the number, the head SHA, the head and base branches, and the title and author
when GitHub gives them. See [ADR-0005](../decisions/0005-pull-requests-run-on-the-merge-commit.md).

## Other options

| Option | Effect |
| --- | --- |
| `--image` | Choose a Tart image. The default is `hugi-golden`. |
| `--tools` | Select `workflow` (default) or `mise`. See [tool sources](tools.md). |
| `--cache-dir` | Override the [GitHub repository cache](source.md). |
| `--logs` | Write to this directory. Hugi creates it if missing and expands a leading `~/`. [Log lookup](../guides/logs.md) by ID excludes custom locations. |
| `--format json` | Print the report as JSON. |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Pass. |
| 1 | Fail. A step failed or timed out, or Hugi could not interpret the lane or resolve its tools. |
| 2 | Usage error. No job, no unique row, missing or unrelated upstream output, or a false job condition gives no verdict. |
| 3 | No verdict. Check source access, VM startup, guest loss, [an exit status that Hugi cannot read](workflows.md#exit-status), or a runner error. For a pull request, check the API and the current merge. |
| 130 or 143 | Ctrl-C or SIGTERM. Hugi tries to delete the VM and print a report with no verdict. |

A run that Ctrl-C or SIGTERM cuts short has the reason `interrupted`.
Ctrl-C also stops the VM. If the VM exits as you press it, the reason is
still `interrupted`. If the last step has ended and Hugi is copying its log,
the run keeps its verdict and the exit code is still 130 or 143.
A second Ctrl-C exits immediately. The VM stops, but its clone can remain.
Cleanup stops after four minutes.
If Hugi cannot delete a VM, it warns and reports the name without changing
the verdict. [Check for a leftover VM](../guides/run-cleanup.md).
