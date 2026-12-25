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

The service log names the browser that asked, by its name and ID. So does the
[record](records.md#cancel) of a run that someone tried to cancel. GitHub does not
get the name.

## Cancel

The control asks first. If merging the pull request
[requires the lane](#lanes-that-merging-requires), the question says so.

1. Hugi interrupts the run, as it does when the [service stops](coordinator.md#shutdown). The service goes on.
2. The pages say that the run is being canceled. Hugi deletes the VM.
3. Hugi finishes the record with the reason `canceled`, and posts `error`.

The lane then stays canceled, also after a restart, until someone runs it again or
the pull request or branch gets a new commit. Other lanes of the commit still run.

A verdict wins. If the steps are over with a verdict when the request arrives, Hugi
posts that verdict. The run's page says that the run ended first. A second request
for the same run changes nothing.

If GitHub does not take the status, Hugi keeps it and posts it again, as it does an
[unposted verdict](coordinator.md#retry-rules). The lane does not run meanwhile. A
restart forgets the status, and the lane then runs again.

## Run again

Hugi checks these conditions in order. The first that fails disables the button, and
the page says why.

1. Hugi has polled since it started, and its last poll read the repository.
2. The run's head commit is the head of an open pull request that the [allowlist](configuration.md) admits, or the tip of the default branch. If the pull request has a newer commit, the page links to its last run of the lane.
3. The last poll selected the lane for that commit. A refused declaration selects none.
4. The lane does not run now, and does not wait in the [queue](coordinator.md#queue-order) for its turn or for a quiet host.

When someone asks, Hugi reads the pull request or the branch from GitHub once more, so
it does not post on a commit that was replaced since the poll. It then posts `pending`.
The next poll queues the lane, in its usual place.

- Hugi forgets a [retry delay](coordinator.md#retry-rules) or an unposted status of the lane, because the request replaces both.
- A pull request's lane runs at the merge that is current then.
- The page shows the lane's place in the queue, and [updates itself](dashboard.md#updates) until the lane starts.
- A second request before that poll posts nothing.

If GitHub cannot be read or does not take the status, the page says that the lane did
not start, and why. During a [rate-limit wait](coordinator.md#rate-limit-waits), it
says when to try again. Hugi does not try again by itself.

## Lanes that merging requires

For a pull request's lane, Hugi reads from GitHub which statuses the base branch
requires, in classic branch protection and in rulesets. This needs no permission beyond
[those the App has](../guides/coordinator.md#give-the-github-app-access). Hugi reads them only when a page needs them, and
keeps the answer for 10 minutes. A page waits at most two seconds for it. If Hugi
does not know, the pages do not mention merging.
