# Lane declaration

The coordinator reads `.github/hugi.yaml` from the commit under test.
For a pull request, that is the merge commit. A missing file selects no lanes
and produces no status. A manual run can select a job without this file.

## Repository layout

This example shows the files that select and define one lane in shadow.

```text
.github/
|-- hugi.yaml          Selects the job and macOS matrix rows.
`-- workflows/
    `-- ci.yml         Defines the triggers, matrix, and steps.
```

For a `test` job with a matrix over `os` and other keys, this declaration
selects every row where `os` matches `macos-latest`.

```yaml
lanes:
  - workflow: ci.yml
    jobs: [test]
    matrix:
      os: macos-latest
```

## Entry fields

The root accepts only `lanes`, a nonempty list. Each entry accepts these keys.

| Field | Meaning |
| --- | --- |
| `workflow` | Required file name or repository path. A bare name means a file under `.github/workflows/`. |
| `jobs` | Required nonempty list of distinct job IDs. Declared jobs cannot use `needs`. |
| `matrix` | Optional filter of strings, numbers, or booleans. It applies to every listed job. Omit it for jobs without a matrix. |
| `tools` | Optional [tool source](tools.md). Defaults to `workflow`. The other choice is `mise`. |

A path must name a direct child of `.github/workflows/` or `.github/hugi/`.
Use a path from the repository root, such as `.github/hugi/mac.yml`.
Leading slashes, empty components, `.`, and `..` are invalid. Only the
[manual command](run.md) accepts a leading `./`.

Hugi uses YAML 1.2 core rules. Values such as `yes` and `no` are strings.
Directives, duplicate keys, merge keys, anchors, aliases, and explicit tags are invalid.

## Selection and refusal

Hugi applies `include` and `exclude` before filtering. Each row must match
every supplied key under the [manual matrix comparison rules](run.md#select-a-matrix-row).
Omitted keys can take any value. A lane's identity includes the job ID and
the entire row, including keys from `include`. Moving the file or changing
the tool source preserves this identity.

Hugi refuses the whole declaration for any of these problems.

- Invalid schema, missing workflow or job, invalid workflow, or a job with `needs`.
- Invalid push or pull request filters, even for the other event.
- A matrix that cannot expand at read time, a filter that matches no row of a listed job, or a row that cannot be selected uniquely.
- A selected [runner label](workflows.md#runner-labels) outside the supported set.
- Duplicate identities or [status names](statuses.md#names) that collide.
- A declaration over 64 KiB, referenced workflows over 1 MiB in total, or more than 256 lanes.
- A matrix with more than 256 keys, 256 `include` entries, or 256 `exclude` entries.

If the deciding event refuses the declaration, Hugi posts one failure status
named `hugi`. No new lane runs for that commit. Existing verdicts stand. A problem in an individual step or tool instead fails its lane.

## Event selection

The coordinator checks default branch pushes and open pull requests from
admitted authors. It applies skip instructions, workflow `on` filters, then
the job's `if` condition. An excluded lane has no run or status. A required
status can therefore block a merge indefinitely.

| Case | What Hugi observes |
| --- | --- |
| Pull request activity | Polls match `opened`, `synchronize`, and `reopened`. An activity filter must include at least one of these. |
| Default branch push | Path filters compare the tip with its first parent. A multi-commit push can hide earlier changes. A tag-only trigger does not match. |
| Large changes | Hugi can see files beyond GitHub's path filter limit. |
| Other events | Hugi checks the push and pull request entries. Invalid entries for other events can affect GitHub alone. |

See [ADR-0004](../decisions/0004-lanes-declared-in-hugi-yaml.md#events)
for the exact skip instructions and [ADR-0005](../decisions/0005-pull-requests-run-on-the-merge-commit.md)
for commits that represent more than one event.
