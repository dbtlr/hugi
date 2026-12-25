# Run page

With [web settings](configuration.md#web-origin), the coordinator can link
a GitHub status to its run. The page is read-only. It is part of the
[dashboard](dashboard.md), and shows the run list beside the run on a wide screen.
It can show every run in the runs directory, including manual runs.

Only a [paired browser](pairing.md) can see a run. Every other browser gets the
pairing page at every address except `/hugi.js`, the pages' script. The script
is the same for everyone and holds nothing about runs. The pairing page does not
show whether a run exists.
Pairing does not replace a private network. Keep access restricted to operators.

## Listener

Hugi listens only on `127.0.0.1` at `web.port`. For access from another
device, you need a private route from `web.url` to that listener.
A proxy on a tailnet is one option. Hugi does not check the route.
The listener opens after startup cleanup and before the first poll.
Shutdown drops open connections immediately.

If the port cannot open, Hugi logs the error and continues without **Details**
links. A listener on all interfaces may still allow the loopback bind.
Choose an unused port and restart the service after fixing a conflict.
An unexpected request error produces a log entry and a generic 500 response.
It does not interrupt a run.

## What the page shows

A finished run shows its lane, repository, head, tested merge when applicable,
pull request, start time, and duration. It compares a pass with the lane's
[usual pace](dashboard.md#usual-pace).

| Result | Heading |
| --- | --- |
| Pass | `Passed` and the duration. |
| Fail, with a step that explains it | The step's name and `failed` or `timed out`. |
| Fail, without one | `detail` or, if absent, `reason`. |
| No verdict | `No verdict:` and the cause. |

Below the heading, a failure that a step explains shows its full cause. In the last
two rows, the heading is the full cause.

**What it printed** shows the last 40 lines of the [step that explains the run](records.md#which-step-explains-a-run).
A control opens the rest. If that step has no log, the page says so.

**Where the time went** lists the steps in record order. Each shows its name, its
outcome, and its log. With [step times](records.md#step-times), it also shows the
step's duration and its place in the run. Possible labels include `passed`,
`failed`, `timed out`, `did not run`, and `resolved before the run`. An allowed
failure or timeout adds `, continued`. Unknown outcomes keep the recorded text. Two
or more steps that passed in under five seconds are together in one group at the
end. Skipped steps that are then adjacent form a group too.

**What the Mac was doing** shows the [load](records.md#host-load) at the start
and any [wait for a quiet host](records.md#host-wait). **How it ran** shows the
tool choice, the [image](records.md#image), and the version of Hugi. The page
leaves out each fact that an older record lacks.

The coordinator's [active run](coordinator.md#service-state) has a [live page](#live-run).
Any other unfinished record shows only the lane, commit, and start time, because a
[running record](records.md#record-contents) has no steps. The page says that the
run is a manual one or did not finish. It cannot tell which. A killed process can
leave such a record.

For the first six hours after a run starts, the page of an unfinished run
[updates itself](dashboard.md#updates).

## Live run

The page of the active run fills the width, without the run list. It shows the
elapsed time, the [pace](dashboard.md#pace-of-a-run-in-progress), the expected
finish, and the Mac's load at the start beside the load that is usual for the lane.
It leaves out each fact that it does not have. When the run ends, the page loads
again as the page of a finished run.

**Splits** lists the steps in the order they run. Steps that Hugi
[resolved before the run](../supported-actions.md) are not in it.

| Step | What its row shows |
| --- | --- |
| Finished | Its outcome, its duration, its usual time, and the difference. |
| Current | Its time so far, its usual time, and `running`. |
| Not started | Its name and its usual time. A condition can still skip it. |
| Skipped | `did not run`. |

Before the first step, the page says that Hugi is preparing the VM.

If the last run of the lane for the same pull request tested another commit and
failed, the page names the [step that explains it](records.md#which-step-explains-a-run)
and says when that step usually starts. It stops once that step ends in this run. The
page says nothing if this run has no step with that name.

The steps are in the coordinator's memory only. They are gone when the run ends,
and the finished record replaces them. The page of a manual run never has them.

### Live output

Beside the steps, the page shows the end of the current step's log: the last 200
lines within its last 64 KiB, as [log text](#log-text). It follows the output while the
end is in view. If someone scrolls up or selects text, the page leaves the view where
it is.

Watching a run never changes its verdict.

- Hugi reads the log only when a page asks. A page asks every two seconds while it is visible. No page asks when nobody has one open.
- Hugi makes one read at a time, however many pages ask. A page that asks within one second of the last read gets that answer.
- A read takes at most 64 KiB. Hugi stops one that brings more. If a step prints faster than that, the page misses the output in between.
- A read has five seconds. Hugi starts no other read until that one's process is gone.
- A read that fails or takes too long never counts toward the check that the VM still answers, and the step does not wait for it. Hugi logs the first one of each run as a warning.
- Hugi abandons a read when its step ends. The [step log](records.md), which Hugi copies after the step ends, stays the record of what the step printed.

If Hugi cannot read the output, the page says so and keeps the last output it has. A
step that has printed nothing yet has a message of its own. A browser that runs no
script shows the steps and a note that live output needs one.

## Log text

Each log shows up to its last 1 MiB. A truncated log starts on the first
whole line in that range, or at the start of the range if none follows
a line break. The page marks truncation. Many logs can make a large page.

Invalid UTF-8 becomes replacement characters. The page strips terminal
escapes and controls except tabs and newlines. It drops carriage returns
before newlines. Elsewhere on a line, only text after the last carriage
return remains. All record and log values are HTML-escaped.

## HTTP responses

The server can reject malformed HTTP with a plain 400 before Hugi handles it.
It rejects a request body over 4 KiB with a plain 413.
Hugi checks the host, the pairing, the path, and the method, in that order,
before looking up a run.

For `127.0.0.1` and `localhost`, the `Host` header must include the listener port.
For the host in `web.url`, include a port only if the configured origin specifies one.

A request with a wrong host gets 421, paired or not. An unpaired request then
gets the first answer that applies. Only the first depends on the path. The 429
and 403 answers are the pairing page.

| Status | Condition |
| --- | --- |
| 200 | GET or HEAD on `/hugi.js`. |
| 405 | The method is not GET, HEAD, or POST. The response includes `Allow: GET, HEAD, POST`. |
| 429 | Pairing is [stopped after wrong codes](pairing.md#codes). `Retry-After` gives the seconds that remain. The tenth wrong code gets this answer too. |
| 403 | GET or HEAD. |
| 403 | POST from another origin. Hugi neither checks nor counts the code. |
| 403 | POST with a wrong code. |
| 303 | POST with a right code. The browser is paired and goes to the same address. |

The page sends the code to the address it was opened at. Hugi accepts it only
with an `Origin` header that is exactly `web.url`, `http://127.0.0.1:<web.port>`,
or `http://localhost:<web.port>`.

A paired request gets the first answer that applies.

| Status | Condition |
| --- | --- |
| 200 | GET or HEAD on `/hugi.js`, or on `/hugi.css`, the pages' styles. |
| 303 | GET or HEAD on `/pair`. The browser goes to `/`. |
| 404 | `/runs/<run id>/output` for a run that is not the active one, with any method. |
| 200 | GET or HEAD on `/runs/<run id>/output`: the [live output](#live-output) as a part of a page. |
| 303 | POST on `/`, `/pair`, `/runs`, or `/runs/<run id>`. The browser goes to the same address. A second tab that still shows the pairing page sends one. The code stays unused. |
| 404 | A path that this table does not name. A trailing slash or partial ID is invalid. Only the [run list's queries](dashboard.md#run-list) have an effect. |
| 405 | Another method. The response includes `Allow: GET, HEAD`. |
| 503 | A [search](dashboard.md#search) on `/runs` or `/runs/<run id>` while four others wait. The response includes `Retry-After: 5`. |
| 200 | `/` or `/runs`. |
| 404 | The run does not exist or retention removed it. A run must be a real direct child of the runs directory. |
| 500 | Hugi refuses the record or cannot read it. The reason uses paths relative to the runs directory. |
| 200 | Valid run or orphan. An orphan page explains the missing record. An unreadable, missing, or unsafe step log produces a message beside that step. |

Hugi sets these headers on its pages. HEAD omits the body. A 303 has no page
and sets only `Cache-Control` from this list.

```text
Content-Type: text/html; charset=utf-8
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cache-Control: no-store
```

No page runs an inline script, so text from a log or a record cannot run as one.

The pairing page carries its styles and fonts. It loads only `/hugi.js` and asks for
no updates, so two headers differ.

```text
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
Referrer-Policy: same-origin
```

`/hugi.js` and `/hugi.css` have the content types `text/javascript` and `text/css`,
both in UTF-8, and the same `X-Content-Type-Options`. A page asks for each with
its version in the query string, so a browser keeps the file until Hugi changes it.

```text
Cache-Control: private, max-age=31536000, immutable
```

[Find the logs from the terminal](../guides/logs.md)
