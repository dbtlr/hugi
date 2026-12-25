# GitHub commit statuses

Hugi posts as the [GitHub App](../guides/coordinator.md#give-the-github-app-access).
The host signs a short-lived JSON Web Token (JWT) with the private key. It exchanges
that token for an installation token scoped to one repository. The host
caches the token until shortly before expiry and uses it for reads and posts.
The key and tokens never enter the VM.

## Names

| Lane | Context |
| --- | --- |
| Job `build` without a matrix | `hugi / build` |
| Job `test` with `os: macos-15` and `xcode: 16` | `hugi / test (macos-15, 16)` |
| Refused declaration | `hugi` |

A lane name includes its job ID and matrix values in key order.
JavaScript puts integer-like keys such as `'2'` first.
The workflow path and tool source have no effect.
Keep the matrix key order when [moving a job](../guides/promotion.md).

GitHub can treat two contexts as one. Hugi ignores case, accents, and
trailing spaces for this comparison. It treats `ß` like `s`.
A collision or a character outside the Basic Multilingual Plane makes
the declaration invalid.

## State and description

A run normally goes from `pending` to `success` or `failure`. A [canceled](#canceled-runs)
run goes to `error`.
A refusal gives one `failure` on `hugi`. A lane that fails before VM
preparation has no run ID. See [coordinator retries](coordinator.md#retry-rules)
for missing statuses.

A pull request status goes on the head. Its description identifies the
tested merge, so [the comparison](compare.md) can detect a base change.

```text
Passed [run 2026-11-19T233200Z-abcdef123-Xy7Kq2] (merge 0123456789ab)
```

GitHub allows 140 characters. Hugi shortens the step name and cause first.
It keeps the run ID and merge ID intact. An invalid run directory name
or an ID over 80 characters causes an error.

If the [run page](run-page.md) is available, **Details** opens
`<web.url>/runs/<run id>` on pending and final statuses with IDs.
Statuses without an ID have no link. Only a [paired browser](pairing.md) can see the run.

## Canceled runs

When someone [cancels a run](controls.md#cancel), Hugi posts `error`, with the run ID
and, for a pull request, the merge ID of the run.

```text
Canceled [run 2026-11-19T233200Z-abcdef123-Xy7Kq2] (merge 0123456789ab)
```

`error` settles the lane, so it does not run again by itself. GitHub does not count it
as a pass. Hugi posts `error` for nothing else.

## Run again

When someone asks to [run a lane again](controls.md#run-again), Hugi posts `pending`
with this description. It replaces the earlier status. It has no run ID, merge ID, or link.

```text
Running: not started, asked to run again
```

The run's own `pending` status replaces it.

## Waiting for a quiet host

When the host first holds a lane, Hugi posts `pending` with this description.
The status has no run ID, merge ID, or link.

```text
Running: not started, waiting for a quiet host
```

Hugi posts it once per lane and wait. The run's own `pending` status replaces it.
If the lane never runs, the status stays. See
[quiet-host waits](coordinator.md#quiet-host-waits).

## Rate limits

GitHub can refuse a status post, or the token request before it, for a rate limit.
Hugi then starts a [rate-limit wait](coordinator.md#rate-limit-waits).

| Refused status | What Hugi does |
| --- | --- |
| `pending` | Logs it and continues: the run goes ahead, or the lane keeps waiting for a quiet host. Hugi does not send it again. |
| `success`, `failure`, or `error` | Keeps the status in memory. Posts it again after the wait, without running the lane, even if the commit is no longer a head. The [retry rules](coordinator.md#retry-rules) say when Hugi drops it instead. |
| `pending` for [Run again](controls.md#run-again) | Tells the person who asked. Does not send it again. |
| Refused declaration (`hugi`) | Posts it again at a later poll, if the declaration is still refused. |
