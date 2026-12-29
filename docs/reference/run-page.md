# Run page

With [web settings](configuration.md#web-origin), the coordinator can link
a GitHub status to its run. It is part of the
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
| Fail, with a step that explains it | The step's name and `failed` or `timed out`. After `failed`, the [error](failures.md#what-the-page-shows) if Hugi can read one. |
| Fail, without one | `detail` or, if absent, `reason`. |
| Canceled | `Canceled during` and the step that ran then, or `Canceled` if none did. |
| No verdict | `No verdict:` and the cause. |

Below the heading, a failure that a step explains shows its full cause. For a
failure without such a step, and for no verdict, the heading is the full cause.
If a step explains the failure, and failed or timed out, the page has [**Copy for an agent**](failures.md#copy-for-an-agent)
beside **Run again**. It then lists [what failed](failures.md#what-the-page-shows) and shows the
[evidence about the cause](failures.md#evidence-about-the-cause).

A canceled run's page says that the run has no result, which browser canceled it, and
when. It says that the lane
stays canceled until it runs again or gets a new commit and, if Hugi knows, whether
merging [requires the lane](controls.md#lanes-that-merging-requires). If the run ended
before Hugi could cancel it, the page says that the result stands.

The page of a finished run has [**Run again**](controls.md#run-again). If someone asked
for the run, the page says which browser did.

**What it printed** shows part of the log of the [step that explains the run](records.md#which-step-explains-a-run):
the lines around the [failure](failures.md#what-the-page-shows) if Hugi can read one, and the last 40 otherwise.
A control opens the rest. If that step has no log, the page says so. The page of a
canceled run does not have this part.

**Where the time went** lists the steps in record order. Each shows its name, its
outcome, and its log. With [step times](records.md#step-times), it also shows the
step's duration and its place in the run. Possible labels include `passed`,
`failed`, `timed out`, `canceled`, `did not run`, and `resolved before the run`. An allowed
failure or timeout adds `, continued`. The step that a cancel
stopped is `canceled`, although its record says that it failed. Unknown outcomes keep the recorded text. Two
or more steps that passed in under five seconds are together in one group at the
end. Skipped steps that are then adjacent form a group too.

**What the Mac was doing** shows the [load](records.md#host-load) at the start, the load that is
[usual for the lane](dashboard.md#usual-pace),
and any [wait for a quiet host](records.md#host-wait). **How it ran** shows the
tool choice, the [image](records.md#image), and the version of Hugi. The page
leaves out each fact that an older record lacks.

The coordinator's [active run](coordinator.md#service-state) has a [live page](#live-run).
Any other unfinished record shows only the lane, commit, and start time, because a
[running record](records.md#record-contents) has no steps. The page says that the
run is a manual one or did not finish. It cannot tell which. A killed process can
leave such a record.

The page of the active run [updates itself](dashboard.md#updates) until the run ends.
The page of any other unfinished run does so for the first six hours after it started.

## Live run

The page of the active run fills the width, without the run list. Its heading is the
lane. Below it are the pull request, the head commit, and the tested merge, as on the
page of a finished run. The page then shows the elapsed time, the
[pace](dashboard.md#pace-of-a-run-in-progress), the expected finish, and the Mac's load
at the start beside the load that is usual for the lane. It leaves out each fact that it
does not have. It has [**Cancel run**](controls.md#cancel). **How it ran** and the link to GitHub appear once the run ends. The page
then loads again as the page of a finished run.

**Splits** lists the steps in the order they run. Steps that Hugi
[resolved before the run](../supported-actions.md) are not in it.

| Step | What its row shows |
| --- | --- |
| Passed | Its duration, its usual time, and the difference. |
| Failed or timed out | Its duration, its usual time, and its outcome in place of the difference. |
| Current | Its time so far, its usual time, and `running`. |
| Not started | Its name and its usual time. A condition can still skip it. |
| Skipped | `did not run`. |

A step stays current until Hugi has read its command files and copied its log. Before
the first step, the page says that Hugi is preparing the VM. After the last one, the steps are over, and
it says that Hugi is cleaning up. No step is current then, and there is no output.

If the last run of the lane for the same pull request tested another commit and
failed, the page names the [step that explains it](records.md#which-step-explains-a-run)
and says when that step usually starts. It stops once that step ends or is skipped in
this run. The page says nothing if this run has no such step.

The steps and the load at the start are in the coordinator's memory only. This page drops
them when the finished record replaces them. Home drops them once Hugi has also posted
the status. The page of a manual run never has them.

### Live output

Beside the steps, under the name of the current step, the page shows the end of its log:
the last 200 lines within its last 64 KiB, as [log text](#log-text). Each answer replaces
the one before. The page follows the output while the end is in view. If someone scrolls
up or selects text, the page leaves the output as it is until the end is in view again.

An answer names its step. If that is not the step that the page shows as current, the
page asks for the steps at once, and shows the output only under its own step.

Watching a run never changes its verdict.

- Hugi reads the log only when a page asks. A page asks every two seconds while it is visible. No page asks when nobody has one open.
- Hugi makes one read at a time, however many pages ask. A page that asks within one second of the last read of the same step gets that answer.
- A read takes at most 64 KiB. If a step prints faster than that, the page misses the output in between.
- A read in the VM has five seconds. Hugi starts no other read until that one's process is gone.
- A read that fails or takes too long never counts toward the check that the VM still answers, and the step does not wait for it. Hugi logs the first one of each run as a warning.
- Hugi abandons a read when its step ends, and shows nothing from it. The [step log](records.md) stays the record of what the step printed.

Hugi performs some steps from the Mac: the checkout, **Tool environment**,
**Install tools from mise config**, and `jdx/mise-action`. It writes their log on the Mac
as they run, so it reads that file and not the VM. The other rules above still apply.

If Hugi cannot read the output, the page says so and keeps the last output it has. A
step that has printed nothing yet has a message of its own. If the output's address
answers 404, the run has ended, and the page loads again. A browser that runs no script
shows the steps and a note that live output needs one.

If the page [loses contact](dashboard.md#updates), the current step's row says `last seen`
in place of `running`. The output stays, and says when it stopped.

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
It rejects a request body over 20 KiB with a plain 413.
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
| 403 | POST without a code. Hugi does not count it. |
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
| 303 | GET or HEAD on `/runs/<run id>/cancel` or `/runs/<run id>/again`. The browser goes to the run's page. |
| 303 | GET or HEAD on `/problems/<id>/note`. The browser goes to the problem's page. |
| 303 | POST on `/`, `/pair`, `/runs`, `/runs/<run id>`, `/problems`, or `/problems/<id>`. The browser goes to the same address. A second tab that still shows the pairing page sends one. The code stays unused. |
| 303 | POST with a code on a control's or a note's address, from such a tab, or without a note on a note's address. Nothing changes, and the code stays unused. The browser goes to the page of the run or the problem. |
| 404 | A path that this table does not name. A trailing slash or partial ID is invalid. Only the queries of the [run list](dashboard.md#run-list) and of [problems](problems.md) have an effect. |
| 403 | POST on a control's or a note's address from [another origin](controls.md#who-can-use-them). |
| 404 | POST on a control's address for a run that does not exist. |
| 303 | POST on a control's address that Hugi accepts, or that asks again for what was asked. The browser goes to the run's page. |
| 409 | POST on a control's address that the run's state rules out. The answer is the run's page, which says why. |
| 503 | POST on `/runs/<run id>/again` during a [rate-limit wait](coordinator.md#rate-limit-waits), or one that starts it. The answer is the run's page, which says when to try again. The response includes `Retry-After`. |
| 502 | POST on `/runs/<run id>/again` when GitHub cannot be read or does not take the status. The answer is the run's page, which says why. |
| 404 | POST on `/problems/<id>/note`, if no error of a problem has that ID. Nothing changes. The answer shows the text that was sent. |
| 413 | POST on `/problems/<id>/note` with more than 2,000 characters. Nothing changes. The answer is the problem's page, with the text in the form. |
| 303 | POST on `/problems/<id>/note` that Hugi saved. The browser goes to the problem's page. |
| 500 | POST on `/problems/<id>/note` that Hugi could not save. The answer is the problem's page, with the text in the form. |
| 405 | Another method. The response includes `Allow: GET, HEAD`, and `POST` on a control's or a note's address. |
| 200 | `/runs/<run id>/output` for the active run: the [live output](#live-output) and its step, as a part of a page. Before the first step and after the last, it says that no step runs. |
| 404 | `/runs/<run id>/output` for any other run. |
| 503 | A [search](dashboard.md#search) on `/runs` or `/runs/<run id>` while four others wait. The response includes `Retry-After: 5`. |
| 200 | `/`, `/runs`, or `/problems`, or `/problems/<id>` for a problem. While Hugi still [reads the logs](problems.md#limits), each page of problems says so, whatever the ID. |
| 404 | `/problems/<id>`, if no error of a problem has that ID. |
| 404 | The run does not exist or retention removed it. A run must be a real direct child of the runs directory. |
| 500 | Hugi refuses the record or cannot read it. The reason uses paths relative to the runs directory. |
| 200 | Valid run or orphan. An orphan page explains the missing record. An unreadable, missing, or unsafe step log produces a message beside that step. |

Hugi sets these headers on its pages. HEAD omits the body. A 303 has no page
and sets only `Cache-Control` from this list.

```text
Content-Type: text/html; charset=utf-8
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: same-origin
Cache-Control: no-store
```

`same-origin` tells no other site which run you came from. With `no-referrer`, a browser
would send a form without its origin, and Hugi would refuse it.

No page runs an inline script, so text from a log or a record cannot run as one.

The pairing page carries its styles and fonts. It loads only `/hugi.js` and asks for
no updates, so one header differs.

```text
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
```

`/hugi.js` and `/hugi.css` have the content types `text/javascript` and `text/css`,
both in UTF-8, and the same `X-Content-Type-Options`. A page asks for each with
its version in the query string, so a browser keeps the file until Hugi changes it.

```text
Cache-Control: private, max-age=31536000, immutable
```

[Why a run failed](failures.md) · [Find the logs from the terminal](../guides/logs.md)
