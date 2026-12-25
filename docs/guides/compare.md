# Compare Hugi with GitHub

During **shadow**, Hugi posts advisory statuses while GitHub runs the same jobs.
Use the comparison report to find differences before you require a lane.

## Get a report

Run the command on the Mac with the [GitHub App key and configuration](coordinator.md).
The App needs **Actions** read access on the repository. The repository can be
outside the enrolment list.

Replace `dbtlr/loomcli` with the repository you want to check. The default
window covers the last 14 days. For a busy repository, start with a recent
date to conserve [API requests](../reference/compare.md#request-budget).

```sh
hugi compare dbtlr/loomcli
```

To choose the start date or save a report for analysis, use these forms.

```sh
hugi compare dbtlr/loomcli --since 2026-11-20
hugi compare dbtlr/loomcli --format json > comparison.json
```

## Read the evidence

Start with the counts for each lane. Check the entries below the counts.

| Finding | What to check |
| --- | --- |
| Hugi passes and GitHub fails | Look for a failure that Hugi missed. After promotion, the hosted job can no longer catch it. |
| Hugi fails and GitHub passes | Compare the first failing step, tool versions, and host load. |
| Ran again | The commit has an earlier result for this lane. If that was another verdict, find out why before you count the agreement. |
| Selection differs | Check the job condition for that event. |
| Not comparable | Read the reason. A canceled or missing run gives no evidence for or against promotion. |

For a disagreement on a pull request, compare the tested commits first.
A base branch update can change the merge between runs. Check the hosted
job link and Hugi's [step log](logs.md). A rerun with a different outcome
can help explain a difference.

An agreement does not prove that both runs tested the same merge.
The report starts with Hugi statuses, so it misses jobs that only GitHub ran.
Check the [selection limits](../reference/lanes.md#event-selection) separately.

The report makes no promotion decision. Once you can explain each difference,
review the [promotion requirements](promotion.md#before-you-promote).

[Comparison rules and exit codes](../reference/compare.md)
