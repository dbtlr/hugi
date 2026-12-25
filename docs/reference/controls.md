# Cancel and run again

The [dashboard](dashboard.md) has two controls. Each is
[one commit status](../decisions/0010-a-person-acts-on-a-lane-through-its-status.md),
so Hugi stores no request.

| Control | Where | What Hugi posts |
| --- | --- | --- |
| **Cancel run** | Home and the [live page](run-page.md#live-run), while a run is active and has a record | [`error`](statuses.md#canceled-runs), once the run has stopped |
| **Run again** | The page of a finished run | [`pending`](statuses.md#run-again), at once |

Both work in a browser that runs no script.

## Who can use them

A request must come from a [paired browser](pairing.md), and from one of Hugi's own
pages. The `Origin` header must be exactly `web.url`, `http://127.0.0.1:<web.port>`,
or `http://localhost:<web.port>`. Hugi refuses any other request and changes nothing.

The service log names the browser that asked, by its name and ID. So does the record
of a run that someone [canceled](records.md#cancel) or [asked for](records.md#run-again).
GitHub does not get the name.

## Cancel

The control asks first. If merging the pull request
[requires the lane](#lanes-that-merging-requires), the question says so.

1. Hugi interrupts the run, as it does when the [service stops](coordinator.md#shutdown). The service goes on.
2. The pages say that the run is being canceled. Hugi deletes the VM.
3. Hugi finishes the record with the reason `canceled`, and posts `error`.

The lane then stays canceled, also after a restart, until someone runs it again or
the pull request or branch gets a new commit. Other lanes of the commit still run.

A second request for the same run changes nothing. The first rule that applies decides
a request that comes late:

- **The steps are over with a verdict.** The verdict stands, and Hugi posts it. The pages have no **Cancel run** from then on. Hugi refuses a request, and the page says that the run ended first.
- **Hugi accepted the request, but the last step still ended with a verdict.** The verdict stands, and the page says so.
- **The steps are over without a verdict.** Hugi cancels the run, although only the cleanup is left. The lane does not run again by itself.

A run that is being canceled stays canceled if the service stops before it ends. Hugi
then posts `error` if it has the time.

If GitHub does not take the status, Hugi keeps it and posts it again, as it does an
[unposted verdict](coordinator.md#retry-rules). The lane does not run meanwhile. A
restart forgets the status, and the lane then runs again.

## Run again

Hugi checks these conditions in order. The first that fails disables the button, and
the page says why.

1. Hugi has polled since it started, and its last poll read the repository.
2. The run's head commit is the head of an open pull request that the [allowlist](configuration.md) admits, or the tip of the default branch. If the pull request has a newer commit, the page links to its last run of the lane.
3. The last poll selected the lane for that commit. A refused declaration selects none, and neither does a pull request without a current merge commit.
4. With `pending` on the lane's status, the next poll would queue the lane. It would not if the commit's `hugi` status has a verdict, even one from a declaration that is fixed since, or if another event of the commit comes first and settles it.
5. Hugi has finished with this run: its status is posted, or kept to be posted later.
6. The lane does not run now, and does not wait in the [queue](coordinator.md#queue-order) for its turn or for a quiet host.

When someone asks, Hugi reads the pull request or the branch from GitHub once more. It
posts nothing unless the pull request is still open and admitted with that commit as its
head, or the commit is still the tip of the default branch. It then posts `pending`.
The next poll queues the lane, in its usual place.

- Once GitHub has taken `pending`, Hugi forgets a [retry delay](coordinator.md#retry-rules) or an unposted status of the lane. If GitHub refuses it, both stay as they are.
- The lane runs for the event that the poll picks for the commit. A pull request's lane runs at the merge that is current then.
- Until a poll that started after the request has read the repository, the page says that Hugi was asked, and that the lane joins the queue at the next poll. Hugi does not poll during a run, so it says that too if a run is active.
- The page then shows the lane's place in the queue and, if home has one, the [time it should start](dashboard.md#home). It [updates itself](dashboard.md#updates) until the lane starts.

Hugi remembers the request in memory, with the browser that asked. Until that poll, a
second request posts nothing. The lane's next run records the browser. A restart
forgets the request, but `pending` is on GitHub, so the lane still runs.

Posts for one lane go one at a time, so that no status replaces a later one. No poll and
no VM waits for a request that is on its way to GitHub. Only the final status of the
lane's own run does.

If GitHub cannot be read or does not take the status, the page says that the lane did
not start, and why. During a [rate-limit wait](coordinator.md#rate-limit-waits), it
says when to try again. Hugi does not try again by itself.

## Lanes that merging requires

For a pull request's lane, Hugi reads from GitHub which statuses the base branch
requires, in classic branch protection and in rulesets. This needs no permission beyond
[those the App has](../guides/coordinator.md#give-the-github-app-access). Hugi reads them only when a page needs them, and
keeps the answer for 10 minutes. After a read that fails, it waits a minute before the
next one. It reads nothing during a [rate-limit wait](coordinator.md#rate-limit-waits).
A page waits at most two seconds for an answer. If Hugi does not know, the pages do not
mention merging.
