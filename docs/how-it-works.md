# How Hugi works

Hugi schedules macOS verification on your Mac. GitHub supplies commits and
receives [commit statuses](reference/statuses.md). The coordinator polls
GitHub, so the Mac needs no public endpoint or inbound webhook.

## Which commit does Hugi test?

On the default branch, Hugi tests the branch tip. On a pull request,
Hugi tests the merge that GitHub prepares against the base branch.
The status belongs to the head commit. That is where GitHub looks for it.

```mermaid
sequenceDiagram
    participant G as GitHub
    participant H as Hugi
    participant V as Fresh VM
    H->>G: Poll
    G-->>H: Head and merge
    H->>H: Select lane
    H->>G: Head pending
    H->>V: Test the merge
    V-->>H: Step outcomes and logs
    H->>H: Delete VM
    H->>G: Verdict on head
```

The diagram shows a run that produces a verdict. If the VM cannot boot,
the lane has no verdict. The [coordinator](reference/coordinator.md) can retry it.
After a restart, Hugi looks for missing verdicts again. It needs no saved queue.

A change to the base branch can change the merge without changing the head.
The status description includes the merge ID so that you can tell which code ran.
See [pull request selection](decisions/0005-pull-requests-run-on-the-merge-commit.md).

## Who controls a run?

The operator chooses repositories and pull request authors in the
[host configuration](reference/configuration.md). A pull request cannot give
itself access by changing files in the repository.

The repository's [lane declaration](reference/lanes.md) selects jobs and matrix rows.
The workflow defines the steps once. Hugi reads the workflow at the commit
under test and checks the [actions](supported-actions.md) before it starts the VM.
If Hugi cannot interpret a step, the lane fails.

## Where does the code run?

The host reads [source files](reference/source.md) as data. Tart clones a
[golden image](guides/image.md) for each run. The guest receives the commit
and installs the [tools](reference/tools.md). The workspace stays empty until
the checkout step. Hugi runs the job's commands in the guest and collects
[logs](guides/logs.md) before it deletes the VM.

The GitHub App key and tokens stay on the host. Use Hugi only for
[verification](decisions/0002-verification-only.md). Keep secrets out of the
image, repository, and logs.

## When does the verdict count?

During **shadow**, GitHub runs the same job. Hugi's status is advisory.
A person reviews the [comparison report](guides/compare.md) and decides
whether to [require Hugi's verdict](guides/promotion.md).
After promotion, only Hugi runs that lane. A [fallback](guides/fallback.md)
restores the hosted job during an outage.

[All documentation](README.md)
