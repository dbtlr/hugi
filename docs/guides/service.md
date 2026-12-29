# Check and manage the service

[Install the coordinator](coordinator.md) before you use these commands.
Run them on the Mac as the user who installed the launchd agent.

## Check the service

```sh
hugi service status
hugi logs --service
```

The report shows whether the agent is installed and running. The `unit`,
`output`, and `log` rows locate its files. The output can read `(file missing)`
until the first start. An older agent may need a reinstall. The log reads
`(no records yet)` until Hugi writes to it.

An installed agent adds these rows in order.

| Row | Meaning |
| --- | --- |
| `run` | Lane status name, repository, commit, and elapsed time since selection, or `idle`. The label `(preparing)` lasts until the VM is about to boot. |
| `queue` | Candidates from the last poll and the number that wait to run again or to post a verdict. |
| `host wait` | The first lane in the queue that waits for a [quiet host](../reference/coordinator.md#quiet-host-waits), when Hugi first held it, and the reading that holds it, or `none`. |
| `last poll` | Time the poll ended and `ok` or the number of failed reads. A whole poll failure counts as one. During a [rate-limit wait](../reference/coordinator.md#rate-limit-waits), the row also shows when the wait ends. |
| `start` | Start time or the reason Hugi refused the last start. |
| `leftover VMs` | Service VMs from Tart and its store, except the active VM. Shows `none` or a listing error when applicable. |

The first five rows come from `service.json`. They are current only if a
live process holds the [lock](../reference/coordinator.md#startup) and its
process ID matches both the lock and state files. Otherwise the rows can
show stale data. The last row uses Tart from your shell and checks for
partly deleted VMs too. It excludes the active VM only when the state is live.

## Distinguish a delay from an outage

Hugi polls between runs. Compare the age of the last poll with the run time.

| Observation | Next step |
| --- | --- |
| A lane is within its usual run time. | Wait for the queue to advance. A pending status appears near VM startup, or earlier when the lane waits for a quiet host. |
| `host wait` names a lane. | Wait, or reduce the host's load. The lane starts at its [cap](../reference/coordinator.md#quiet-host-waits) at the latest, or after the run that is active then. |
| The pending lane matches the active run. | Wait for the run to finish. Its [run page](../reference/run-page.md) says if it is not the active run. |
| The agent stopped or refused to start. | Check the startup error in the service log. |
| The service is idle for several poll intervals or reads fail repeatedly. | Check the service log for a stalled poll or repository error. |
| You cannot reach the Mac. | Treat this as an outage. |
| A Hugi step fails repeatedly while GitHub passes. | Check the [image and tool versions](image.md#diagnose-a-tool-verification-failure). |

If recovery would delay merges too long, [restore the hosted checks](fallback.md).

## Restart or reinstall

After changing the configuration, restart the service. Hugi reads the file
only at startup. A restart interrupts any active run.

```sh
hugi service restart
```

The `install`, `start`, and `restart` commands wait three seconds and read the
agent twice. Each fails if the agent exits or restarts in that time.
If you are not logged in to the Mac's desktop, `install` writes the agent
without starting it, and the agent starts at your next login. `start` and
`restart` fail until then.

After moving Hugi, Tart, or Git, install the service again.
Use a built binary. Loom refuses to install a development invocation.
For example, on a Mac with Homebrew under `/opt/homebrew`, set the search path explicitly.

```sh
PATH=/opt/homebrew/bin:/usr/bin:/bin ~/.local/bin/hugi service install
```

Installation copies only absolute `PATH` entries. It writes nothing unless
they locate both Tart and Git. Reinstalling also updates the output path and
stop timeout. Remove the obsolete `path` configuration key before upgrading.

## Stop or remove the agent

Wait until `run` shows `idle`. Stop the agent before you uninstall it.

```sh
hugi service stop
hugi service status
```

Check the `leftover VMs` row. If a VM remains, verify its name and
[remove that VM](run-cleanup.md). To remove the agent, run the next command.

```sh
hugi service uninstall
```

To start an installed agent again, use the start command.

```sh
hugi service start
```

## Check paths after a reboot

The user agent starts at login. Automatic recovery after a reboot requires
that user to log in automatically. launchd restarts an agent that exits.

The agent uses launchd's environment and the saved `PATH`. By default it
has no `HUGI_CONFIG`, `HUGI_CACHE_DIR`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`,
`XDG_CACHE_HOME`, or `TART_HOME`. Leave those variables unset in the shell
to inspect the same files and VM store.

```text
~/
|-- .config/hugi/config.yaml     Host settings
|-- .cache/hugi/repos/           Git clones and locks
|-- .local/state/hugi/
|   |-- serve.lock               One coordinator per user
|   |-- service.json             Last service state
|   |-- pairing/                 Paired browsers and unused codes
|   |-- notes/                   Notes on problems
|   `-- runs/                    Run records and step logs
|-- .tart/vms/                   Tart VM store
`-- Library/Logs/hugi/
    |-- serve.log                Agent output and startup errors
    `-- hugi.jsonl               Structured service log
```

The agent output file does not rotate. A refused start can add an error
every 10 seconds. Fix the cause before clearing the file.
See [service logs](logs.md#read-the-service-log) for rotation and search limits.
