# Find the logs for a run

On GitHub, open **Details** on the lane status if it has a [run page](../reference/run-page.md).
[Pair the browser](pair.md) first.
Otherwise, copy the run ID from the status description. A manual run prints
the log directory. Its final path component is the ID for a default location.

```text
Failed at Test: exit 3 [run 2026-11-19T233200Z-abcdef123-Xy7Kq2] (merge 0123456789ab)
```

## Read a step log

On the Mac that ran the lane, replace the sample ID with yours.
A prefix works if it identifies one run.

```sh
hugi logs 2026-11-19T233200Z-abcdef123-Xy7Kq2
```

The summary includes the tool source, the quiet-host wait, host load, and any leaked VM when
available. Hugi prints the log of the [step that explains the run](../reference/records.md#which-step-explains-a-run).
Use `--all` for every step log. Add `--format json` for structured output.

```sh
hugi logs 2026-11-19T233200Z-abcdef123-Xy7Kq2 --all
hugi logs 2026-11-19T233200Z-abcdef123-Xy7Kq2 --all --format json
```

The JSON report has a top-level `logs` array. Each entry includes the log
path and either `contents` or a read `error`. The separate `record` field
holds the run record. If the directory has no record, `note` explains why.

If you chose a custom `--logs` path, open that directory directly.
Hugi cannot find it by ID. An unknown ID or refused record exits 1.
If Hugi failed before it could prepare a VM, check the command output or
status description. There may be no record.

## Read the service log

Use the service log for startup, polling, and status errors.

```sh
hugi logs --service
hugi logs --service --lines 100 --format json
```

The default is 50 records. The range is 1 to 10,000. Hugi reads at most
the last 4 MiB of `~/Library/Logs/hugi/hugi.jsonl`. A record that begins
before that point is absent. Long lines can reduce the count.
JSON output wraps a non-JSON line in a `raw` field.

Hugi rotates the file at 10 MB and keeps five old files. Other commands
also write their own log records. For launchd output, see [service paths](service.md#check-paths-after-a-reboot).
