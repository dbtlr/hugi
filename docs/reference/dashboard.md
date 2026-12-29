# Dashboard

With [web settings](configuration.md#web-origin), the coordinator serves pages
that show what the Mac is doing and every run it keeps. Two [controls](controls.md)
cancel the active run and run a lane again. A person can also write a [note](problems.md#notes) on a problem. Only a [paired browser](pairing.md) can see
or use them.

| Address | Page |
| --- | --- |
| `/` | [Home](#home): the active run, today's runs, the queue, and the last runs. |
| `/runs` | [Run list](#run-list), with search and filters. |
| `/runs/<run id>` | [One run](run-page.md). |
| `/problems` | [Problems](problems.md): failed runs grouped by the error they share. |

Every page links to home, the run list, and the problems, unless it only says what is missing or went wrong.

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
Its place is the time that a usual run takes to get as far. The first rule that applies
gives it.

| State | Place |
| --- | --- |
| The current step has a usual time and a usual start. | The usual start, plus the time in the step up to its usual time. |
| The [steps are over](run-page.md#live-run), and a step that ran has both. | The usual start plus the usual time of the last such step, plus the time since the last step that ran ended. |
| An earlier step that ran has both. | The usual start plus the usual time of the last such step. |
| No step has started, and the first one has a usual start. | The elapsed time, up to that usual start. |
| Otherwise | The elapsed time. |

- The place is never past the lane's usual pace.
- The run is behind by the elapsed time less its place, or ahead if that is negative. Under two seconds is on pace.
- The expected finish is the start plus the lane's usual pace plus the time behind, or less the time ahead. It is never earlier than now.

So a slow start of the VM counts as time behind, and a run past its usual pace is
always behind.

Without a usual pace for the lane, the pages show no pace and no expected finish. Nor do
they once a step has failed the run, while Hugi runs the steps that still apply, or
once the steps are over without a [verdict](run.md#exit-codes).

If a lane has several steps with one name, Hugi compares the first with the first, the
second with the second, and so on.

## Home

The heading gives the first state that applies.

| State | What home shows |
| --- | --- |
| A lane runs | The lane, its commit or pull request, how far it is behind or ahead of its [usual pace](#pace-of-a-run-in-progress), and when it should finish. If that time has come, home gives the lane's usual pace instead. The track shows how far it has come. |
| The host holds a lane | The lane that is next, the reading that holds it, and the time it starts [at the latest](coordinator.md#quiet-host-waits). |
| Nothing runs | The last run and its result. |

The track is as long as the lane's usual pace. The runner stands at the run's
[place](#pace-of-a-run-in-progress), and a line marks the elapsed time, where the usual
pace would be. Both wait before the flag. Marks divide the track where the steps usually
start. The track names the current step and as many of the longest others as fit. A
narrow page names only the current step.

Without a usual pace, home shows no finish time and leaves the runner at the start.
Once a step has failed the run, the heading names that step, the runner stays where it
was, and the line is gone. Home still names the current step in both states.

While Hugi [cancels](controls.md#cancel) the run, the heading says so, and home shows no
pace.

If the steps are over without a [verdict](run.md#exit-codes), the heading says so while
Hugi cleans up. It then names no step, even if one failed. The runner stays where the
last step that ran left it, or at the start if none ran, and the line is gone.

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

On a wide screen, the first run on the page is open beside the list. If that run is
active, a summary with a link to its [live page](run-page.md#live-run) stands there.

| Query | Meaning |
| --- | --- |
| `show=failed` | Runs that failed. |
| `show=none` | Finished runs without a verdict, canceled ones included. |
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
search, the list of [problems](problems.md), every page of problems while Hugi still reads the logs, an unfinished run's page, and a finished run's page while its lane waits to
[run again](controls.md#run-again) update this way. The [live output](run-page.md#live-output)
has a cycle of its own, every two seconds.

Once Hugi has read the logs, the problem beside the list does not update, so an update never touches a note that someone is typing.

If two requests in a row fail, of either kind, the page says that it lost contact, and since
when. It keeps what it last showed, stops counting time, and keeps trying. An answer
with a status below 500 is not a failure, even if it says that something is missing.
A browser that is no longer paired gets the pairing page.

In a browser that runs no script, home, an unfinished run's page, and the page of a run
whose lane waits to run again reload every 30 seconds. So does a page of problems while Hugi still reads the logs. The run list and the other pages of problems do not, because a reload would clear what someone
is typing.

[Pair a browser](../guides/pair.md) · [Run page](run-page.md) · [Run records](records.md)
