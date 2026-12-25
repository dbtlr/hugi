# Dashboard

With [web settings](configuration.md#web-origin), the coordinator serves pages
that show what the Mac is doing and every run it keeps. The pages are read-only.
Only a [paired browser](pairing.md) can see them.

| Address | Page |
| --- | --- |
| `/` | [Home](#home): the active run, today's runs, the queue, and the last runs. |
| `/runs` | [Run list](#run-list), with search and filters. |
| `/runs/<run id>` | [One run](run-page.md). |

No page or search holds up a poll, a run, or a status. Hugi reads files for a page
without blocking the coordinator, and gives way to it between files.

Times use the Mac's time zone. The [run page reference](run-page.md) covers the
listener and every HTTP response.

## Usual pace

The usual pace of a lane is the median duration of its last 30 passes. Hugi finds
them by repository and status name, so moving a workflow file keeps the pace.
Status names compare as GitHub compares them.

- A run is compared only with passes that ended before it started.
- With fewer than five such passes, the pages show no pace and no comparison.
- A step's usual time follows the same rule. It uses only passes that recorded [step times](records.md#step-times) for a step with that name.
- A run that failed or has no verdict is not compared. It stopped early.
- The usual load of a lane is the median one-minute [load at the start](records.md#host-load), by the same rule. It uses only passes that recorded one.
- The usual start of a step is the median time from the start of the run to the start of the step, by the same rule.

### Pace of a run in progress

Hugi knows the steps of the [active run](coordinator.md#service-state) while it runs.
It compares them with the usual pace as follows.

- A finished step is behind by its duration less its usual time, and ahead if that is negative.
- The current step is behind by the time it has spent past its usual time. Until then it adds nothing.
- A step with no usual time adds nothing, and neither does a skipped one.
- The run is behind or ahead by the sum. A sum under two seconds is on pace.
- The expected finish is the start plus the lane's usual pace plus that sum. It is never earlier than now.

Before the first step starts, Hugi compares only the elapsed time with the lane's
usual pace. Without a usual pace for the lane, or once a step has failed the run, the
pages show no pace and no expected finish.

## Home

The heading gives the first state that applies.

| State | What home shows |
| --- | --- |
| A lane runs | The lane, its commit or pull request, how far it is behind or ahead of its [usual pace](#pace-of-a-run-in-progress), and when it should finish. The track shows how far it has come. |
| The host holds a lane | The lane that is next, the reading that holds it, and the time it starts [at the latest](coordinator.md#quiet-host-waits). |
| Nothing runs | The last run and its result. |

The track is as long as the lane's usual pace. The runner stands at the elapsed time
less the time the run is behind, and a line marks the elapsed time itself, where the
usual pace would be. Both wait before the flag. Marks divide the track where the steps
usually start. The track names the current step and as many of the longest others as
fit. A narrow page names only the current step.

Without a usual pace, home shows no finish time and leaves the runner at the start.
It still names the current step.

**Today on the Mac** covers the runs that started since midnight. It has one
row per repository. It counts manual runs too. A run that crosses midnight
belongs to the day it started.

**Up next** lists the [queue](coordinator.md#queue-order) in order, with the reason
each lane waits. Hugi does not poll during a run, so the list can miss newer
commits. It shows when Hugi last read GitHub, or that it has not read it yet. If
the queue is empty, it says that nothing is waiting and still shows that time.

**Just finished** lists the last six finished runs.

The header says whether the Mac is quiet or busy, by the same rule as a
[quiet-host wait](coordinator.md#quiet-host-waits). Hugi reads the load for the
pages at most once every 10 seconds, and only while someone looks.

## Run list

The list shows runs from newest to oldest, 100 to a page. The runs of one pull
request on a page form a group, which stands where its newest run does. A run
without a [recorded pull request](records.md#pull-request) is grouped by commit.
The first page, without a filter or a search, starts with the lanes that wait in
the [queue](coordinator.md#queue-order). A run with an unusable record is not listed, but its
address still explains why.

| Query | Meaning |
| --- | --- |
| `show=failed` | Runs that failed. |
| `show=none` | Finished runs without a verdict. |
| `q=<text>` | Runs that match a [search](#search). |
| `before=<run id>` | Runs older than that run. |

If no run matches, the page says so, names the search and the filter, and links to
the full list. Hugi ignores an unknown or invalid value. The filters are links and the search is
a form, so both work in a browser that runs no script.

## Search

A search finds text in any case. It does not support patterns. Hugi uses the
first 200 characters and ignores space at either end.

Hugi first checks the record of every run: ID, repository, lane, commits, pull
request, step names, and cause. It then reads the step logs of the other runs, from
newest to oldest. It reads the last 1 MiB of each log. With `before`, both cover
only runs older than that run.

Reading logs stops once five seconds have passed, or once the runs read so far hold
100 matches. Hugi checks both after each run, so it always finishes the logs of the
run it is reading. The page lists the newest 100 matches it found, so a run that
matched by its record can be older than the last log read.

If logs remain, the page says how far back it read them, also when nothing matched.
It links to the same search from that point. That page can repeat a run that matched
by its record. No log is skipped.

- One search reads logs at a time. Up to four more wait their turn. Hugi answers a further one with 503.
- A search stops when its browser leaves.
- Hugi keeps the last few results until a run starts, ends, or is deleted. The same search then reads no logs, as when you open a run it found.

## Updates

The pages load one script, `/hugi.js`. Every 10 seconds, while the page is visible,
it asks for the page again and shows what changed. Home, the run list without a
search, and an unfinished run's page update this way. The [live output](run-page.md#live-output)
has a cycle of its own.

If two requests in a row fail, the page says that it lost contact, and since
when. It keeps what it last showed, stops counting time, and keeps trying.
A browser that is no longer paired gets the pairing page.

In a browser that runs no script, home and an unfinished run's page reload every 30
seconds. The run list does not, because a reload would clear a search that someone
is typing.

[Pair a browser](../guides/pair.md) · [Run page](run-page.md) · [Run records](records.md)
