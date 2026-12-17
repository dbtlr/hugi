# Run page

With [web settings](configuration.md#web-origin), the coordinator can link
a GitHub status to its run. The page is read-only and has **no login**.
It can show every run in the runs directory, including manual runs.
Keep access on a private network restricted to operators.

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
start time, duration, and tool choice when available. A pass reads `Passed.`
A failure shows `detail` or, if absent, `reason`. A run without a verdict
prefixes the cause with `No verdict:`. The page capitalizes the first letter
of the cause and adds a final period if needed.

Steps appear in record order. Each shows its number, name, and outcome.
Possible labels include `passed`, `failed`, `timed out`, `did not run`,
and `resolved before the run`. An allowed failure or timeout adds `, continued`.
Unknown outcomes keep the recorded text. The page groups adjacent skipped steps.

The [step that explains the run](records.md#which-step-explains-a-run)
opens at its last log line. If that step has no log, the page says so.
If no step explains the run, all steps start closed.

A running record has no steps yet. It shows the lane, commit, start time,
and tool choice when present. For the first six hours, the `Refresh` header
requests a reload every 30 seconds. A killed process can leave an unfinished
record, so the page alone cannot prove that a run is active.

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
Hugi checks the host, path, and method before looking up a run.

For `127.0.0.1` and `localhost`, the `Host` header must include the listener port.
For the host in `web.url`, include a port only if the configured origin specifies one.

| Status | Condition |
| --- | --- |
| 421 | The `Host` header matches none of the allowed values. |
| 404 | The path differs from `/runs/<run id>`. A trailing slash or partial ID is invalid. The query string has no effect. |
| 405 | The method is neither GET nor HEAD. The response includes `Allow: GET, HEAD`. |
| 404 | The run does not exist or retention removed it. A run must be a real direct child of the runs directory. |
| 500 | Hugi refuses the record or cannot read it. The reason uses paths relative to the runs directory. |
| 200 | Valid run or orphan. An orphan page explains the missing record. An unreadable, missing, or unsafe step log produces a message beside that step. |

Hugi sets these headers on its responses. HEAD omits the body.

```text
Content-Type: text/html; charset=utf-8
Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cache-Control: no-store
```

[Find the logs from the terminal](../guides/logs.md)
