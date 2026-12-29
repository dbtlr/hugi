# Source snapshots and Git cache

The Mac reads workflow and toolchain files as data. Repository code runs
in the VM. [Manual runs](run.md) accept two kinds of source.

## Local repository

Hugi reads the repository in place. A subdirectory or linked worktree works.
Before boot, Hugi creates a temporary bare repository at depth one.
It shares only that commit with the VM, read-only. The snapshot excludes
the original configuration, remote URL, other refs, and untracked files.
Hugi deletes the snapshot after the run.

A local partial clone on Git 2.44 or later uses `GIT_NO_LAZY_FETCH`.
A missing blob gives no verdict. Older Git can fetch it anonymously.
Global `safe.directory` exceptions have no effect. Use a clone you own.

## GitHub repository

The manual command and coordinator share private bare partial clones.
The cache root comes from `--cache-dir`, then `HUGI_CACHE_DIR`, then
`$XDG_CACHE_HOME/hugi`. This example shows the default layout.

```text
~/.cache/hugi/repos/
|-- .partial/                         Clones still in progress
|-- owner__name.git/                  Completed bare clone
`-- owner__name.git.hugi-lock         Lock for this repository
```

Hugi refuses a clone that is a symbolic link, belongs to another user,
or allows another user to write. A clone's own Git settings can rewrite
a URL, so ownership matters.

## Access and locking

Hugi drops inherited `GIT_*` variables. It ignores system and global Git
settings and replacement refs. It disables credential helpers, extra HTTP
headers, prompts, hooks, `core.fsmonitor`, `core.alternateRefsCommand`,
and `core.sshCommand`. With `HOME=/dev/null`, Git cannot use your `.netrc`.

Network fetches use HTTPS and an explicit GitHub URL. Only the fetch
that builds a local snapshot uses the file transport.

Each Git call runs in its own process group. Ctrl-C or a service stop ends
the running call, and Hugi starts no later one. The coordinator also limits
each call to ten minutes. In both cases Hugi sends SIGTERM to the group.
If Git is still running after one second, Hugi sends SIGKILL to the group.
Hugi then waits one more second before it stops waiting. Once Git itself
has exited, Hugi sends its group no further signal. A helper that outlives
Git can keep running.

On macOS the kernel holds a lock per cached repository. Hugi locks during
clone, fetch, and revision resolution. It releases the lock before reading
files. A manual run waits until the lock is free or you interrupt it.
Ctrl-C or a service stop ends the wait at once.
The coordinator waits up to ten minutes, then gives no verdict.
On other systems the lock is absent. Concurrent runs must use separate caches.

## Recovery

The kernel releases the lock when Hugi exits. Under the lock, Hugi removes
unfinished clones and Git lock files inside the clone. It does not follow
links outside. A Git process that outlives Hugi can lose its lock and fail
its fetch. A later fetch can then succeed.

Hugi disables automatic Git maintenance. It runs maintenance to completion
under the lock to combine small packs from lazy fetches. Lazy fetches after
unlocking take no ref lock. Hugi moves a new clone into place only when complete.
