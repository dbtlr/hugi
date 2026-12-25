# Coordinator behavior

The [coordinator](../guides/coordinator.md) runs one lane at a time on macOS.
It rebuilds the queue from GitHub at each poll. A restart can recover work
even if the previous process missed an event.

## Startup

Hugi takes an exclusive lock at `~/.local/state/hugi/serve.lock`.
This path stays fixed even when `XDG_STATE_HOME` changes. The startup
cleanup covers the entire Tart store. A second coordinator must find the same lock.

The status command briefly takes the lock to test it. A contender tries up
to ten times, 20 ms apart. If the lock stays busy, Hugi reports the running
process ID and leaves that process's state alone. The kernel releases the lock
on exit, including a crash.

Startup requires valid [configuration](configuration.md), a readable
[App key](../guides/coordinator.md#give-the-github-app-access), and Tart and
Git on `PATH`. A refused start exits 1. Hugi writes the reason to standard
error and the service log. Except for a lock refusal, it also updates the state.
The `start` row usually shows the refusal as stale because the process has
already exited. launchd retries every 10 seconds.

Hugi then removes leftover `hugi-svc-*` VMs. It checks Tart's list and
directories under `$TART_HOME/vms` or `~/.tart/vms`. This finds VMs that
a partial deletion hid from the list. A missing store is empty. The directory
scan skips files and symbolic links. Hugi asks Tart to delete each VM.
For a link that Tart lists, Tart removes only the link.
A read or deletion error goes to the log and startup continues.

Manual runs use `hugi-run-*` and can use the second guest slot.
Hugi starts the optional [dashboard](dashboard.md) before the first poll.

## Poll and run

1. Read the default branch tip and admitted open pull requests for each
   repository. Apply the [event rules](lanes.md#event-selection).
2. Post each missing declaration refusal. Build the queue of lanes that no final status settles.
3. Select the first candidate outside its retry delay. Read the host. If it is
   saturated, [wait for a quiet host](#quiet-host-waits) and start no lane.
   Otherwise recheck a pull request before running it. Use the same checked
   merge for selection and execution.
4. If the lane or its tools cannot be read or resolved, report failure before
   VM startup. The status has no run ID. A source access failure gives no verdict.
5. For a runnable lane, create the [record](records.md) and post `pending`
   with its ID before booting `hugi-svc-<id>`. Run the steps and post
   [the final status](statuses.md). A failed VM deletion adds a warning
   with the lane, commit, and VM name. The next start retries cleanup.
6. A poll is due when `poll_interval` has elapsed since the last poll started
   and no [rate-limit wait](#rate-limit-waits) holds it. If a poll is due, poll again.
   Otherwise take the next available candidate, as in step 3.
   If none remains, wait for the next poll.

A poll costs about four GitHub API requests per repository and two more
per admitted open pull request. At 60 seconds per poll, a 5,000-request
hourly limit covers about 39 such pull requests for one repository before
other activity. A pull request run usually adds three requests. A declaration
refusal adds one. Fast failures can consume many requests.
[Comparisons share the limit](compare.md#request-budget).

## Retry rules

| Event | Coordinator response |
| --- | --- |
| A poll cannot read a repository, branch, or pull request. | Skip the affected commit until a later poll, except a lane that the host [holds](#quiet-host-waits). Log each distinct failure once and log recovery. |
| GitHub refuses any request for a [rate limit](#rate-limit-waits). | Hold the next poll. A refused read also skips what it was reading, as above. |
| The host is [saturated](#quiet-host-waits). | Hold each lane for no longer than its cap. Keep polling. |
| The head changed, the pull request closed, or a current merge is unavailable. | Drop the candidate without a status or delay. Reconsider it at the next poll. |
| The new merge has an invalid declaration. | Post the declaration failure. |
| Selection changed at run time, including a missing declaration or changed trigger. | Drop the lane without a status. Log the mismatch once and apply the no-verdict delay. |
| The pending post fails. | Log the failure and continue the run. |
| The run has no verdict, or the initial pull request read fails. | Leave any pending status in place. Wait five minutes. Double the delay after each repeat, up to one hour. |
| Someone [cancels the run](controls.md#cancel). | Post `error`, which settles the lane. If the post fails, treat it as a verdict's, below. |
| Someone asks to [run a lane again](controls.md#run-again). | Post `pending`. Once GitHub has taken it, end the lane's delay and drop its unposted status. The next poll queues it. |
| The VM runner throws unexpectedly. | Finish the record with no verdict. Log the lane and commit as an error. Apply the same delay. |
| The final status post fails. | Keep the verdict. Retry the post at every poll without running the lane again. After a rate limit, the next poll comes after the wait. |

Other candidates can run during a delay. Hugi logs repeated waits and
unexpected errors. Each service Git call has a
[deadline](source.md#access-and-locking).

The rules for an unposted verdict also cover the `error` of a canceled run.

Waits and unposted verdicts live in memory. A restart clears them.
A poll also clears a wait when either condition holds.

- All events at that commit were read successfully, no pull request read in that repository failed, and the queue no longer includes the lane. No event selects it, a final status settles it, or a refused declaration settles the commit.
- The entire repository was read successfully and the commit is no longer the head of any pull request or the default branch.

An incomplete read keeps the wait. Only the lane's own repository counts,
even if a fork and its upstream share the commit.

The same conditions decide when Hugi gives up on an unposted verdict.

- When the queue no longer includes the lane, Hugi drops the verdict without another post.
- When the commit is no longer a head, Hugi tries the post once more. During a rate-limit wait, the try comes at the first poll after the wait. If GitHub refuses the try for a rate limit, Hugi keeps the verdict and tries again after that wait. After any other failure, Hugi drops the verdict and logs a warning with the reason. The commit then keeps its last status.

## Rate-limit waits

Hugi recognizes two forms of rate-limit refusal.

| Refusal | GitHub's answer | Time GitHub names |
| --- | --- | --- |
| Secondary limit | 403 or 429 with `retry-after`, while requests remain | `retry-after`: a number of seconds, or an HTTP date |
| Hourly limit | 403 or 429 with `x-ratelimit-remaining: 0` | `x-ratelimit-reset`, in epoch seconds |

Hugi uses `x-ratelimit-reset` only with `x-ratelimit-remaining: 0`. If that
answer also carries `retry-after`, the later time applies. A 429 with requests
left and no `retry-after` is a secondary limit that names no time.

A secondary limit can also answer 403 with requests left and no `retry-after`.
Hugi treats that answer as an ordinary failure and starts no wait.

The rule covers reads, status posts, and App token requests.

- Hugi starts no poll before the named time. One refusal holds polling for at most one hour.
- If GitHub names no time that Hugi can read, Hugi waits one `poll_interval`, or 60 seconds if that is longer.
- The wait covers every enrolled repository, whichever request GitHub refused. GitHub counts the hourly limit per installation.
- The active run continues. Candidates from the last poll still run, subject to their retry delays and to a [quiet-host wait](#quiet-host-waits).
- A poll that is in progress finishes its reads. It posts no kept verdict or refusal while the wait lasts.
- The log warns once when a wait starts. If a later refusal extends the wait, the log gives the new end time at the information level. It reports `cleared` after a poll meets no rate limit.
- A refused read has no warning of its own. A refused post is logged once, at the information level.
- [`hugi service status`](../guides/service.md) shows when the wait ends.

A candidate that runs during a wait can still need GitHub. A refused pull request
read gives no verdict. A refused pending post does not stop the run.

The wait lives in memory. A restart clears it, so Hugi can poll at once.

## Quiet-host waits

A busy host can fail a test that passes on GitHub's runner. Before Hugi starts
a lane, it reads the host's [load](records.md#host-load). The host is saturated
when either condition holds.

- macOS reports memory pressure above normal: `warning`, `critical`, or a level above 1.
- The one-minute load average is above [`quiet_host.load_limit`](configuration.md#keys-and-limits).

A reading that fails holds no lane. Hugi uses the other reading. If it can read
neither the load nor the memory pressure, it starts the lane.

While the host is saturated, Hugi holds each lane that could start, up to a cap.
Hugi keeps polling. It reads the host again at least once per `poll_interval`,
also during a [rate-limit wait](#rate-limit-waits), and when a lane's cap runs out.
A held lane stays in the queue if a poll fails or cannot read its commit. It
leaves the queue when a poll meets one of the [conditions that clear a wait](#retry-rules).

The cap, [`quiet_host.max_wait`](configuration.md#keys-and-limits), applies to
each lane separately.

- A lane's cap counts from when Hugi first holds that lane because the host is saturated. A lane that arrives later has its own cap.
- When a check finds the host quiet or can read neither value, the first lane in the queue starts. The other lanes keep their caps.
- When a lane's cap runs out, that lane starts although the host is saturated. It goes ahead of lanes whose caps have not run out.
- Hugi still runs one lane at a time. If a lane's cap runs out during another run, the host does not hold it again. It starts when its turn comes.
- Hugi keeps a lane's wait and cap until a run of the lane has a [record](records.md). A start that is dropped or ends earlier does not reset them.

Hugi posts one [`pending` status](statuses.md#waiting-for-a-quiet-host) per
lane and wait. During a rate-limit wait, Hugi posts it at a later check, if the
lane still waits then. A post that fails is not sent again. A run that the
wait touched records [how long it waited](records.md#host-wait). A failure on
a saturated host stays a failure.

The log has one line when a wait starts and one when it ends. A wait ends at a
quiet check, at a check that can read neither value, or at a lane's cap.
[`hugi service status`](../guides/service.md) shows the waiting lane.
The wait lives in memory. A restart starts with no wait.
`hugi run` never waits.

## Service state

Hugi writes what it is doing to `~/.local/state/hugi/service.json`, or to
`$XDG_STATE_HOME/hugi/service.json`. Each write is atomic. The file describes the
last write, so it is current only while the [service runs](../guides/service.md#check-the-service).
A later version only adds fields. The fields below keep their names and meanings.
A reader must ignore a field it does not know. The steps of the active run are not in
the file. The [dashboard](dashboard.md) gets them from the coordinator's memory.

| Field | Content |
| --- | --- |
| `pid`, `startedAt` | The process, and when it started. |
| `start` | `kind` is `running`, or `refused` with `at` and `reason`. |
| `lastPoll` | `endedAt`, and `failures`, the number of failed reads. |
| `queue` | `candidates` counts the lanes that the last poll queued. `waiting` counts those of them in a retry delay or with an unposted verdict. `lanes` is the [queue in order](#queue-order). |
| `run` | The active run: `statusName`, `repository`, `commit`, and `startedAt`. `vm` and `runId` appear once the run has a record. |
| `hostWait` | The first lane that the host holds: `statusName`, `repository`, `commit`, `since`, and `reading`. |
| `pollsHeldUntil` | When a rate-limit wait ends. It can be in the past. |

### Queue order

`queue.lanes` lists the lanes in the order Hugi takes them. Hugi writes it after
each poll, when a lane starts or ends, and when the host holds a lane. The active
lane is not in it. After a poll that could not read a commit, that commit's lanes
and kept verdicts are not in it either, except a lane that the host holds. Nor is a
verdict that Hugi keeps for a commit that is no longer a head. The counts beside it
change only at a poll.

Each entry has `repository`, `commit`, and `statusName`. A pull request's entry
has `pullRequest`, with `number` and, when GitHub gave one, `title`. Any other
entry has `branch`. `wait` says why the lane has not started.

| `wait.kind` | Meaning |
| --- | --- |
| `turn` | It can start when the lanes ahead of it have ended. |
| `quiet-host` | The [host holds it](#quiet-host-waits). It starts at `until` at the latest, unless another lane runs then. |
| `retry` | An earlier try gave no verdict. It can start after `until`. |
| `post` | It has a final status that Hugi could not post. It does not run again by itself. |

Lanes that can start or that the host holds come first. Lanes with `retry` follow,
by `until`. Lanes with `post` come last.

## Shutdown

On SIGTERM or Ctrl-C, Hugi stops taking work, interrupts the active run,
and tries to delete its VM. The foreground process allows four minutes.
The launchd agent requests 60 seconds, the maximum from macOS 26.4.
A slow deletion with a retry can take 207 seconds, so launchd can stop
Hugi before cleanup ends. Startup checks for the leftover VM.

An interrupted run gives no verdict. The next coordinator can select it
again. A run that someone had already [canceled](controls.md#cancel) stays canceled. A process killed before finalization leaves a `running` record until
[retention](records.md#retention) removes it.

[Check and manage the service](../guides/service.md)
