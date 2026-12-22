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
Hugi starts the optional [run page](run-page.md) before the first poll.

## Poll and run

1. Read the default branch tip and admitted open pull requests for each
   repository. Apply the [event rules](lanes.md#event-selection).
2. Post each missing declaration refusal. Build the queue of lanes without verdicts.
3. Select the first candidate outside its retry delay. Recheck a pull request
   before running it. Use the same checked merge for selection and execution.
4. If the lane or its tools cannot be read or resolved, report failure before
   VM startup. The status has no run ID. A source access failure gives no verdict.
5. For a runnable lane, create the [record](records.md) and post `pending`
   with its ID before booting `hugi-svc-<id>`. Run the steps and post
   [the final status](statuses.md). A failed VM deletion adds a warning
   with the lane, commit, and VM name. The next start retries cleanup.
6. A poll is due when `poll_interval` has elapsed since the last poll started
   and no [rate-limit wait](#rate-limit-waits) holds it. If a poll is due, poll again.
   Otherwise take the next available candidate. If none remains, wait for the next poll.

A poll costs about four GitHub API requests per repository and two more
per admitted open pull request. At 60 seconds per poll, a 5,000-request
hourly limit covers about 39 such pull requests for one repository before
other activity. A pull request run usually adds three requests. A declaration
refusal adds one. Fast failures can consume many requests.
[Comparisons share the limit](compare.md#request-budget).

## Retry rules

| Event | Coordinator response |
| --- | --- |
| A poll cannot read a repository, branch, or pull request. | Skip the affected commit until a later poll. Log each distinct failure once and log recovery. |
| GitHub refuses any request for a [rate limit](#rate-limit-waits). | Hold the next poll. A refused read also skips what it was reading, as above. |
| The head changed, the pull request closed, or a current merge is unavailable. | Drop the candidate without a status or delay. Reconsider it at the next poll. |
| The new merge has an invalid declaration. | Post the declaration failure. |
| Selection changed at run time, including a missing declaration or changed trigger. | Drop the lane without a status. Log the mismatch once and apply the no-verdict delay. |
| The pending post fails. | Log the failure and continue the run. |
| The run has no verdict, or the initial pull request read fails. | Leave any pending status in place. Wait five minutes. Double the delay after each repeat, up to one hour. |
| The VM runner throws unexpectedly. | Finish the record with no verdict. Log the lane and commit as an error. Apply the same delay. |
| The final status post fails. | Keep the verdict. Retry the post at every poll without running the lane again. After a rate limit, the next poll comes after the wait. |

Other candidates can run during a delay. Hugi logs repeated waits and
unexpected errors. Each service Git call has a
[deadline](source.md#access-and-locking).

Waits and unposted verdicts live in memory. A restart clears them.
A poll also clears an entry when either condition holds.

- All events at that commit were read successfully, no pull request read in that repository failed, and no event selects the lane.
- The entire repository was read successfully and the commit is no longer the head of any pull request or the default branch.

An incomplete read keeps the entry. Only the lane's own repository counts,
even if a fork and its upstream share the commit.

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
- The active run continues. Candidates from the last poll still run, subject to their retry delays.
- A poll that is in progress finishes its reads. It posts no kept verdict or refusal after a rate limit.
- The log warns once when a wait starts. If a later refusal extends the wait, the log gives the new end time at the information level. It reports `cleared` after a poll meets no rate limit.
- A refused read has no warning of its own. A refused post is logged once, at the information level.
- [`hugi service status`](../guides/service.md) shows when the wait ends.

A candidate that runs during a wait can still need GitHub. A refused pull request
read gives no verdict. A refused pending post does not stop the run.

The wait lives in memory. A restart clears it, so Hugi can poll at once.

## Shutdown

On SIGTERM or Ctrl-C, Hugi stops taking work, interrupts the active run,
and tries to delete its VM. The foreground process allows four minutes.
The launchd agent requests 60 seconds, the maximum from macOS 26.4.
A slow deletion with a retry can take 207 seconds, so launchd can stop
Hugi before cleanup ends. Startup checks for the leftover VM.

An interrupted run gives no verdict. The next coordinator can select it
again. A process killed before finalization leaves a `running` record until
[retention](records.md#retention) removes it.

[Check and manage the service](../guides/service.md)
