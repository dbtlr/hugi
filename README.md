# ![Hugi](docs/assets/hugi-banner.svg)

Hugi runs macOS checks on your own Mac and posts the results to GitHub.

Loom ran CI [five times on the same commit](https://dbtlr.com/projects/hugi/).
Three of the ten macOS jobs never got a runner. One waited 25 minutes for a Mac
before it was canceled. It never ran a single test.

That’s why Hugi schedules the work itself. It watches GitHub for new commits,
reads the jobs you choose from your workflow, and runs each one in a fresh
macOS virtual machine. The verdict shows up on the pull request.

Today, Hugi runs Loom’s Node and Bun checks on macOS. Both must pass before
a pull request can merge.

## Try Hugi on your Mac

Start with a macOS job that can run without secrets. In Hugi, a **lane** is
one job with its matrix values fixed. If your test job runs on both Linux
and macOS, you can give Hugi the macOS lane and leave Linux on GitHub.

1. Check that Hugi [supports the actions](docs/supported-actions.md) your job uses.
2. On an Apple silicon Mac, [install Hugi](#installing-a-release) and [Tart](https://tart.run).
3. Download and extract the [Hugi source archive](https://github.com/dbtlr/hugi/releases) for the version shown by `hugi --version`.
4. From the root of the extracted folder, run `image/build.sh` to [build the golden image](image/README.md) that Hugi clones for each run.
5. [Run one lane by hand](#running-a-lane-by-hand) with `hugi run`. You can start with a local repository and skip the GitHub App setup.

When you’re ready to check pull requests automatically, [set up the coordinator](#running-the-coordinator).
Start `hugi serve` while GitHub still runs the same checks. Use
[`hugi compare`](#comparing-verdicts-with-the-hosted-results) to see where the results
differ before you [make Hugi’s verdict required](#promoting-a-repository).

## Principles

- **GitHub supplies commits and receives verdicts; it never schedules.** No run waits on a GitHub runner.
- **The workflow file is the only definition of a lane.** Hugi executes a job's `run:` steps as written and never restates them. A lane takes its tools from the workflow, and also from the repository's mise config when its declaration opts in ([ADR-0006](docs/decisions/0006-a-lane-chooses-where-its-tools-come-from.md)) or its job runs `jdx/mise-action` ([ADR-0007](docs/decisions/0007-a-workflow-installs-tools-from-its-mise-config.md)).
- **Nothing from a pull request runs on the host.** The host reads a commit's files only as data. Every run happens in a VM cloned for that run and deleted afterwards.
- **The repository says what to run; Hugi's configuration says who may run.** A repository lists its lanes in `.github/hugi.yaml` ([ADR-0004](docs/decisions/0004-lanes-declared-in-hugi-yaml.md)). Enrolled repositories and allowlisted authors live outside the repositories.
- **Verification only.** The VM holds no secret and publishes nothing.
- **Reconcile from GitHub's state.** The queue is derived from the commits that lack a verdict, so a restart heals itself.
- **A verdict earns authority.** It starts advisory, in shadow, and becomes a required check only when a person, reading `hugi compare`, judges that it matches the hosted result ([Promoting a repository](#promoting-a-repository)).

## How it works

| Part | What it does |
| --- | --- |
| Poller | Reads the head commit of the default branch and of open pull requests for each enrolled repository. Skips pull requests whose author is not allowlisted. A pull request runs on GitHub's merge commit and its status goes on the head commit ([ADR-0005](docs/decisions/0005-pull-requests-run-on-the-merge-commit.md)). |
| Queue | Holds lanes that have no verdict for their commit, derived again at every poll. The service runs one lane at a time ([Running the coordinator](#running-the-coordinator)). |
| Declaration reader | Reads `.github/hugi.yaml` at a commit and expands it into the commit's lanes: a job id with its complete matrix row, or one refusal that names the cause ([ADR-0004](docs/decisions/0004-lanes-declared-in-hugi-yaml.md)). Because it reads pull-request content on the host, it also refuses a declaration over 64 KiB, workflows it names that total over 1 MiB, more than 256 lanes, and a matrix with more than 256 keys or more than 256 `include` or `exclude` entries. |
| Lane reader | Checks that GitHub would accept the workflow file as a whole, then reads the named job at the commit into a step plan, with its expressions expanded and its read-time conditions decided, failing loudly on anything it cannot read. |
| Toolchain resolution | Maps each setup action in the plan to pinned tool versions or a documented no-op, and a `jdx/mise-action` step to the settings it runs with, and reads the repository's Rust toolchain file. See [supported actions](docs/supported-actions.md). |
| VM lifecycle | Clones a golden image, boots it, fetches the commit, installs the lane's tools in an "Install tools" step, runs the steps, collects logs, and deletes the VM. The workspace is empty until the lane's `actions/checkout` step, which checks the commit out. The image holds warm package caches and default tool versions. Uses [tart](https://tart.run) on Apple's Virtualization framework. |
| Reporter | Authenticates as the Hugi GitHub App and posts a commit status for each lane: `pending` when its run starts, then `success` or `failure`. A refused declaration posts one `failure` status named `hugi`. See [Reporting to GitHub](#reporting-to-github). |
| Comparison | Sets each lane's verdict beside the hosted result of the same lane at the same commit, read from GitHub, for the person deciding a promotion. See [Comparing verdicts with the hosted results](#comparing-verdicts-with-the-hosted-results). |
| Run page | Serves a read-only page for each run from the runs directory, the page a lane status's Details link opens. See [The run page](#the-run-page). |

## Development

Hugi is a TypeScript CLI built on [Loom](https://www.npmjs.com/package/@loomcli/loom) and [Bun](https://bun.sh). `mise.toml` pins the toolchain; run `mise install` to get it.

```sh
bun install       # install dependencies
bun run check     # format, lint and type check
bun run test      # run the tests
bun run build     # build the binary to dist/hugi
./dist/hugi --version
```

A test fixture that makes a git commit must set an explicit author and committer identity, because CI runners have no git user configured. `host-source.test.ts` in `src/source/` does this with the `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables. Run a test with `GIT_CONFIG_GLOBAL=/dev/null` to reproduce CI's git setup locally.

## Running a lane by hand

`hugi run <repository> <commit> <workflow>:<job>` runs one lane at one commit in a throwaway VM and prints a verdict. `<repository>` is `owner/name` for a public GitHub repository, or a path to a local git repository (start it with `./`, `../`, `/`, or `~`). `<commit>` is a sha, a branch, or a tag. For an `owner/name` repository it can also be `pull/<n>`, pull request `<n>`, which runs as a `pull_request` event on GitHub's merge commit ([ADR-0005](docs/decisions/0005-pull-requests-run-on-the-merge-commit.md)). Step logs go to a new directory under `$XDG_STATE_HOME/hugi/runs` unless `--logs` names one; Hugi creates that directory when it is missing, and a leading `~/` in it means your home directory. Add `--format json` for the report as JSON. Each run is kept as described in [Run records and logs](#run-records-and-logs).

`--matrix key=value` picks one row of the job's matrix. Each value matches the row's value as GitHub's `==` does: strings match without regard to case, and values of unlike types are compared as numbers, so `--matrix node=16` matches a numeric `16`. A boolean in the matrix also matches its exact text, so `--matrix enabled=true` matches `true` but `TRUE` does not. The entries together must select exactly one row, and must name every key of that row.

The host reads the workflow and toolchain files as data with `git`; nothing from the repository runs on the host. An `owner/name` repository is read through a bare partial clone in `$XDG_CACHE_HOME/hugi` (override with `--cache-dir` or `HUGI_CACHE_DIR`). The cache is created private to you, and Hugi refuses a cached clone that another user owns or can write, or that is a symbolic link. A local repository is read in place, and never through the cache. It reaches the VM as a snapshot: before booting, Hugi builds a temporary bare repository that holds only the commit, at depth 1, with no config, remote URL, or other ref carried over, and shares it read-only. Untracked files such as `.env` never reach the VM, and a subdirectory or a linked worktree works as well as the repository root. The snapshot is deleted when the run ends. Every `git` call is hardened so that neither the repository nor your git setup can run a program or use a credential:

- Inherited `GIT_*` variables are dropped, and the system and global git config are ignored.
- Only `https` is allowed as a transport. `file`, `ssh`, `ext`, and the rest are refused, and a refresh names `https://github.com/<owner>/<name>.git` instead of a remote. The clone's own config can still rewrite that URL, which is why Hugi refuses a cached clone another user owns or can write. The one exception is the fetch that builds a local repository's snapshot, which may use only `file`.
- Credential helpers, `http.extraHeader`, prompts, hooks, `core.fsmonitor`, `core.alternateRefsCommand`, and `core.sshCommand` are switched off. `git` runs with `HOME=/dev/null`, so a `.netrc` in your home cannot log a fetch in.
- Replacement refs (`git replace`) are ignored, so the files Hugi reads come from the commit the VM receives.
- A local partial clone never fetches a missing object from its promisor remote, with Git 2.44 or later (`GIT_NO_LAZY_FETCH`); an older Git can fetch it anonymously. Reading a file whose blob is not present fails with no verdict.
- Because your global git config is ignored, a `safe.directory` entry there does not apply: git refuses a local repository that another user owns. Clone it as yourself and run `hugi run` on your clone.

`hugi run` and `hugi serve` share the cache, so each cached clone has a lock beside it, `repos/<owner>__<name>.git.hugi-lock`. A run holds the lock while it clones the repository, fetches into the clone, and resolves the commit there, and lets go before it reads any file. A second run of the same repository waits for the lock: `hugi serve` waits up to its git deadline of 10 minutes and then has no verdict, saying another Hugi process holds the clone; `hugi run` waits until the lock frees, or until you interrupt it. The kernel holds the lock and drops it when its holder exits, however it exits, so the lock itself never needs cleaning up. The lock covers Hugi processes, not a git that outlives one: a git still running after its `hugi run` was killed can have its lock files deleted by the next run, so that git's fetch fails and the next one succeeds. Hugi turns off git's automatic maintenance, so the only gits that write the clone are those Hugi starts: its clones and fetches run under the lock, and the lazy fetches that download a file's content after the lock is released take no ref lock. While it holds the lock, Hugi deletes every git lock file (`*.lock`) inside the clone, never following a symlink out of it, and then runs git's maintenance to completion, which packs together the small packs those lazy fetches leave. git leaves lock files when it is killed mid-fetch, for example by a reboot, and any one of them would fail every later fetch of that repository. A first clone is built in a temporary directory under `repos/.partial/` and moved into place only once it is complete, and one that was killed partway is deleted the next time the lock is held, so a half-made clone is never read. The lock is macOS's; on another system Hugi takes none, and runs there must not share a cache.

These examples use the four lanes from the [original timing experiment](spike/ci-timing).

```sh
# norn: push to main
hugi run dbtlr/norn-next 7e71dfe81 ci.yml:platform --ref-name main

# Loom: the node and bun matrices on macOS, with the upstream `changes` output supplied
hugi run dbtlr/loomcli 90f72d52b ci.yml:node_matrix --matrix os=macos-latest \
  --needs changes.outputs.code=true --ref-name main
hugi run dbtlr/loomcli 90f72d52b ci.yml:bun_matrix --matrix os=macos-latest \
  --needs changes.outputs.code=true --ref-name main

# Mimir: the release build for the macOS asset, as the v0.29.0 tag
hugi run dbtlr/mimir 810a1fb3f release.yml:build \
  --matrix os=macos-latest --matrix asset=mimir-darwin-arm64 \
  --ref-type tag --ref-name v0.29.0
```

### Where a lane's tools come from

Hugi resolves a lane's **workflow tools** from the job's setup actions and the repository's Rust toolchain files ([supported actions](docs/supported-actions.md)), and installs them in an "Install tools" step. It then computes the lane's **tool environment** once, with `mise env --json` in a directory outside the workspace, and every step of the lane runs with that environment's `PATH` and the variables it exports, such as `RUSTUP_TOOLCHAIN`. The environment holds the workflow tools and the golden image's default tools. mise's shims are not on a step's `PATH`, so a step runs its tools directly. Each step also keeps the per-tool version variables (`MISE_NODE_VERSION` and the like) and has `MISE_IGNORED_CONFIG_PATHS` set to the workspace, so a step that runs `mise` itself does not read the repository's config. That variable is a runner variable, so a workflow or step can override it. `GITHUB_PATH` additions still go in front of `PATH`. A step's `GITHUB_ENV` writes reach later steps, except `NODE_OPTIONS` in any case, which GitHub's runner refuses; the step's log then carries the runner's error for each such write.

`--tools workflow|mise` chooses the lane's source of tools, and the default is `workflow`: the tool environment is the only source, and the repository's `mise.toml` or `.tool-versions` changes nothing. A repository that keeps its tool versions in mise sets the same choice per entry in `.github/hugi.yaml` with the optional `tools` key, which takes the string `workflow` (the default) or `mise` and is not part of a lane's identity or status name:

```yaml
lanes:
  - workflow: ci.yml
    jobs: [node_macos]
    tools: mise
```

With `mise`, a step named "Install tools from mise config" runs straight after the plan's `actions/checkout` step. It reads the config files at the workspace root, fails the lane when a workflow tool and the config request different versions (naming the tool, both versions and the file), installs the config's tools with mise's lockfile off, and gives the later steps a `PATH` of the workflow tools' bin directories, then the config environment's `PATH`, then the rest. The config's tool variables, such as `RUSTUP_TOOLCHAIN` for a Rust the config pins, win over the image defaults', and a workflow tool's own variables win over the config's. A `tools: mise` lane whose job has no `actions/checkout` step fails before the VM boots. A workflow `BASH_ENV`, `ENV`, `SHELLOPTS`, `IFS`, `POSIXLY_CORRECT`, `POSIX_PEDANTIC`, `TMOUT` or `BASH_FUNC_*` variable does not reach the mise commands of this step, a limit that ADR-0006 records. [ADR-0006](docs/decisions/0006-a-lane-chooses-where-its-tools-come-from.md) and [ADR-0008](docs/decisions/0008-a-config-pinned-tool-wins-over-the-image-default.md) have the rules and their limits.

A job can instead install from its mise config itself, with a `jdx/mise-action` step, so GitHub's runner and Hugi read the same file. That needs no `tools` key. Hugi runs the step at its own place in the job and does what the action does on GitHub's runner: it checks the config against the workflow tools as above, runs `mise install` (with `--locked` when the repository has a mise lock file), and exports to the later steps what the action's inputs select, each true by default: `env` controls mise's variables and, with `export_path`, the `PATH` entries that `mise env --paths` lists; `add_shims_to_path` controls the shims directory and the workflow tools' bin directories ahead of it. The later steps also stop ignoring the repository's config. Its mise commands see only the repository's config, not the image's. The step fails when a command it would put on `PATH` is also a workflow tool's from a different install, because the order of the two on `PATH` can differ from GitHub's. A lane with `tools: mise` that also uses the action fails. [ADR-0007](docs/decisions/0007-a-workflow-installs-tools-from-its-mise-config.md) has the rules, and [supported actions](docs/supported-actions.md#jdxmise-action) lists the inputs Hugi accepts.

A pull request runs on its merge commit:

```sh
# norn: an open pull request, here number 42, as a pull_request event
hugi run dbtlr/norn-next pull/42 ci.yml:platform
```

For `pull/<n>`, Hugi reads the pull request with one unauthenticated call to GitHub's API, subject to GitHub's anonymous limit of 60 requests an hour. It then fetches `refs/pull/<n>/head` and `refs/pull/<n>/merge` into the cache and runs only when the merge is current: the pull request is open and mergeable, the merge ref is the merge commit GitHub reports, the head ref is the head GitHub reports, and the merge commit's second parent is that head. The lane sees `GITHUB_REF=refs/pull/<n>/merge`, `GITHUB_REF_NAME=<n>/merge`, and the head and base branch names in `GITHUB_HEAD_REF` and `GITHUB_BASE_REF`, as on GitHub. The report's `sha` is the merge commit, and its `pullRequest` holds the number and the head commit.

When `<commit>` is a branch or tag name, `--ref-name` defaults to it, and a tag name sets `--ref-type tag` unless you give `--ref-type`. A sha needs `--ref-name`. A name that is both a branch and a tag is refused as a usage error; pass its sha with `--ref-type` and `--ref-name`. `pull/<n>` takes no `--ref-type` or `--ref-name`, and `--event push` with it, or `--event pull_request` without it, is a usage error. For an `owner/name` repository `pull/<n>` always names the pull request; a branch with that name runs by its sha with `--ref-name`. A local repository has no pull requests and refuses `pull/<n>`.

| Exit code | Meaning |
| --- | --- |
| 0 | Verdict pass. |
| 1 | Verdict fail: a step failed or timed out, or the lane could not be read or its tools resolved. No VM boots for an unreadable lane. |
| 2 | Usage error, including a lane selection that picks nothing to run: a missing job, `--matrix` values that select no single combination, an upstream output the lane reads but `--needs` does not supply, a `--needs` entry for a job outside the job's `needs:`, or a job whose `if:` is false for the event. GitHub skips such a job, so Hugi gives no verdict. |
| 3 | No verdict: the VM failed to clone or boot, the VM was lost mid-run, the source could not be fetched or read, or the VM run failed unexpectedly, a fault in Hugi itself. For `pull/<n>`: the pull request does not exist, GitHub's API failed or rate-limited the call, or the pull request has no current merge because it is closed, has a merge conflict, GitHub has not computed the merge for its head yet, or it moved while Hugi read it. |
| 130 | Interrupted by Ctrl-C (143 for SIGTERM). Hugi still deletes the VM and prints the report, with no verdict, before it exits. A second Ctrl-C exits at once, and Hugi exits anyway if cleanup takes more than four minutes; either can leave the VM behind. |

Deleting the VM is best effort. When a delete fails, Hugi warns with the VM's name and still reports the verdict, and the report names the leaked VM. A VM left behind is usually listed by `tart list` with a `hugi-run-` name; remove it with `tart delete <name>`. A delete cut short can leave the VM half removed, its disk gone and its directory still in tart's VM store, and `tart list` then omits it; `tart delete <name>` with the name from the warning still removes it while its `config.json` remains; tart refuses a directory that has lost its `config.json`, and that one has to be removed by hand.

Every accepted macOS `runs-on` label, such as `macos-26` or `macos-latest`, runs on the golden image, which is built from macOS 15. A step that checks the macOS version sees 15 whatever label the lane names.

## Run records and logs

Each run that boots a VM has a run directory under `$XDG_STATE_HOME/hugi/runs`, and a record in it, from the moment the run starts. The directory's name is the run id, such as `2026-11-19T233200Z-abcdef123-Xy7Kq2`. It holds the step logs and `run.json`. `hugi run` writes `run.json` as `running` when it creates the directory, before the VM boots, and rewrites it as `finished` when the run ends; both writes are atomic, so a reader sees the old record or the whole new one. A run that stops before a VM boots (a lane that cannot be read, a tool that cannot be resolved, a commit that cannot be fetched) has no directory and no record.

The record holds the run id, the lane (workflow, job id, complete matrix row, and its status name), the repository, the head commit and, for a pull request, the merge commit that was tested, the event, the start time, and the lane's tools choice: `tools` is `workflow` or `mise`, as [`--tools` or the `tools` key](#where-a-lanes-tools-come-from) set it. A `jdx/mise-action` step installs from the mise config whatever the choice. A record written before Hugi recorded `tools` has none, and still reads. A finished record adds the end time, the verdict with its reason (the cause, when there is no verdict), and each step's index, name, outcome, and log file name. When the run's VM could not be deleted, the finished record names it in `leakedVm`; a record written before Hugi recorded leaked VMs has none, and still reads. A finished record also carries `host`, the host's load at the start and at the end of the run, so a slow burst can be diagnosed later. `host.start` is taken just before the VM is cloned and `host.end` after the VM is torn down, and each holds `takenAt` (ISO 8601 UTC), `loadAverage` (`m1`, `m5` and `m15`, the 1, 5 and 15 minute load averages), `memoryPressure` (`normal`, `warning` or `critical`, or the kernel's number for any other level), `swapUsedBytes`, and `runningVms`, the count of the other tart VMs running on the host: the run's own VM is not yet cloned when `host.start` is taken and is deleted by the time of `host.end`, so it is counted only when teardown leaked it. The snapshot reads the host with `sysctl` and `tart list` and nothing else, each reading given a 5 second deadline and then killed, so one snapshot takes at most 12 seconds. It is best effort: a reading that fails is warned about and left out of the snapshot, a snapshot that read nothing is left out of the record, and neither changes the run's verdict or holds the run up for more than those 12 seconds. A record written before Hugi kept `host` has none, and still reads. A run interrupted during a step names that step in its `detail`, as `interrupted during step 5 "Test"`, and so does a run that ended without a verdict because of a fault in Hugi or the VM during a step, as `the guest agent stopped answering while the step ran (during step 5 "Test")`. Times are ISO 8601 UTC, as `Date.prototype.toISOString` writes them, and a log file name is `NN-<slug>.log`; `hugi logs` refuses a record that says otherwise. A directory that has no `run.json` is an orphan, left by a run that did not finish (for example, `hugi run` was killed before it wrote the record); `hugi logs` says so. A record that cannot be read or is refused makes `hugi logs` fail, and retention ages that directory as it ages an orphan.

The step that explains a run is the first step whose failure or timeout `continue-on-error` did not let pass. When no step's did and the run's `detail` names the last step that ran as the one it ended during, by its number and name, it is that step, even one that exited 0 and reads `passed`: Hugi stopped while the step was finishing, or could not read the command files of a step that exited 0.

`hugi logs <run>` prints a run's summary, with its tools choice, its leaked VM and a `host:` line when the record has them (the load average, memory pressure, swap used and running VM count at the start and at the end, as `host:     start: load 3.2/2.8/2.6, memory normal, swap 1.4 GB, 1 VM running; end: load 4.0/3.1/2.7, memory warning, swap 2.0 GB, 2 VMs running`, leaving out what the record lacks), and the log of the step that explains it. `<run>` is a run id; a prefix works while it names one run. `--all` prints every step's log, and `--format json` prints the record with each printed log's path and contents, for agents. A running run is shown as running, and an orphan as "no record, left by a run that did not finish". `hugi logs` never reads outside the run directory: it refuses a `run.json` that is a symlink or names another run, and a step log that is a symlink or not a regular file. An unknown id, or a record it refuses, fails with exit code 1 and says why. A run kept in a `--logs` directory is not found by id.

Hugi's own steps are numbered apart from the job's: "Install tools" and "Tool environment" are step 0, in that order, and "Install tools from mise config" is numbered one past the plan's highest step number, so the job's own steps keep the numbers the workflow gives them. A log file name's `NN` is that number. "Tool environment" runs before the job's first step, after "Install tools" has passed when the lane has one, and is recorded whether it passes or fails.

A status description carries the run id, such as `Failed at Test: exit 3 [run 2026-11-19T233200Z-abcdef123-Xy7Kq2] (merge 0123456789ab)`, so `hugi logs 2026-11-19T233200Z-abcdef123-Xy7Kq2` works from it. The run id and the merge commit are always kept within the 140 characters; the failing step's name and the cause are shortened first. A run id that is not a run directory's name, or is longer than 80 characters, is an error, not a description.

Retention runs after each `hugi run` writes its finished record. It deletes only real directories directly inside the runs directory that are named like a run; it follows no symlink, and leaves every other entry alone and out of the size. It never deletes the run just written. Otherwise:

- A finished run is deleted when it ended more than `runs.max_age_days` ago.
- A running run is never deleted, unless it is stale: it started more than `runs.max_age_days` ago. It is never deleted to make room.
- An orphan is deleted when its directory's modification time is more than `runs.max_age_days` ago.
- Then, while the runs directory holds more than `runs.max_size_gb`, the oldest runs go (finished runs, and orphans whose directory has been untouched for an hour, but not running runs). Every run directory counts toward the size, a running run and an orphan included.

`hugi run` reads the limits from the configuration file when there is one. With no file the defaults apply. When the file exists but is refused, `hugi run` warns and skips retention for that run, because limits it could not read are not limits to delete by.

## Configuration

Hugi's configuration says which repositories are enrolled and whose pull requests may run. It never says what runs: lanes come from each repository's `.github/hugi.yaml` ([ADR-0004](docs/decisions/0004-lanes-declared-in-hugi-yaml.md)), so a `lanes` key here is refused.

Hugi reads one YAML file: `--config <path>`, else `HUGI_CONFIG`, else `$XDG_CONFIG_HOME/hugi/config.yaml` (`~/.config/hugi/config.yaml` when `XDG_CONFIG_HOME` is unset). Unknown keys are refused.

```yaml
repositories: # required, at least one owner/name; names compare case-insensitively
  - dbtlr/hugi
allowlist: # required, may be empty: GitHub logins whose pull requests run on every enrolled repository
  - dbtlr
poll_interval: 60 # optional, seconds between polls of GitHub, 15 to 3600, default 60
vm: # optional, the size of each run's VM (ADR-0003)
  cpus: 4 # 1 to 16, default 4
  memory_gb: 4 # 2 to 64, default 4
runs: # optional, how much of the runs directory Hugi keeps
  max_age_days: 30 # 1 to 3650, default 30
  max_size_gb: 5 # 1 to 100000, default 5
github_app: # optional; `hugi serve` and `hugi compare` need it, `hugi run` does not
  app_id: 123456 # the App's id, from its settings page
  private_key_path: ~/.config/hugi/app.pem # absolute, or starting with ~/
web: # optional; only `hugi serve` uses it. Without it there is no run page and no Details link
  port: 8470 # required, 1024 to 65535: the loopback port the run page listens on
  url: https://hugi.example.ts.net # required: the http or https origin that reaches that port
```

Commits on a repository's default branch run without the allowlist. The VM size is a tunable setting of [ADR-0003](docs/decisions/0003-one-throwaway-vm-per-run.md); only the coordinator reads it, and `hugi run` always uses the default. The `runs` limits apply to the runs directory ([Run records and logs](#run-records-and-logs)). `web` sets up the run page ([The run page](#the-run-page)): `url` is an origin: `http` or `https`, a host, and an optional port, with no path (a lone trailing `/` is dropped), query, fragment, or credentials. Write it as its origin is written by a browser, which is the form the run page compares a request's `Host` with: a host name in lower-case ASCII (`xn--` for a non-ASCII name), an IPv4 address in four decimal parts, an IPv6 address in its shortest form, and no port 0 or default port (`:443` for `https`, `:80` for `http`). A `url` written any other way is refused with the form to write instead. Every command that reads the configuration validates `web` with the rest of the file, but only `hugi serve` uses it, and a change takes effect when the service restarts. `hugi config check` loads and validates the file, prints the effective configuration with defaults applied (`--format json` for JSON), and exits 1 with the problem and its key path, such as `repositories[2]`, when the file is missing or refused.

Hugi finds tart and git on the `PATH` it runs with. The service gets its `PATH` from the shell that installed it ([Installing the service](#installing-the-service)); an earlier `path` key, which set it in the configuration, is now refused like any unknown key.

## Reporting to GitHub

Hugi posts its verdicts as commit statuses, authenticated as a GitHub App. An organization or user installs the App on each enrolled repository. The App needs these permissions and no others:

| Permission | Access | Why |
| --- | --- | --- |
| Commit statuses | Write | Post each lane's status, and read a commit's statuses, which tell Hugi which lanes already have a verdict. |
| Contents | Read | Read `.github/hugi.yaml` and the workflow files, and, for `hugi compare`, list the default branch's commits and read a commit. |
| Pull requests | Read | List open pull requests and read their merge state, and, for `hugi compare`, find the pull request a commit belongs to. |
| Actions | Read | Read the hosted workflow runs, jobs and job logs that `hugi compare` sets beside the verdicts ([Comparing verdicts with the hosted results](#comparing-verdicts-with-the-hosted-results)). Only that command uses it. |
| Metadata | Read | Mandatory: GitHub grants it to every App. |

The App's private key stays on the host, in the file `github_app.private_key_path` names; the operator creates the App, downloads the key, and stores it there. Hugi refuses a key that is not a regular file, that another user can read or write, that another user owns, or that has an access control list (`chmod 600` it, and `chmod -N` it on macOS). Hugi signs a short-lived JWT with the key, exchanges it for an installation token scoped to one repository, caches the token until shortly before it expires, and uses it for both reads and posts. The key, the JWT and the tokens exist only on the host; none reaches a VM. If `github_app` is missing from the configuration, the code that posts statuses fails and names the key to add.

A lane's status is named from its identity, not its workflow path, so promoting a job to another file keeps the name branch protection requires:

| Lane | Status name |
| --- | --- |
| Job `build`, no matrix | `hugi / build` |
| Job `test`, matrix row `os: macos-15`, `xcode: 16` | `hugi / test (macos-15, 16)` |
| A commit whose lane declaration is refused | `hugi` |

The name lists the matrix row's values in the order the workflow lists its matrix keys, with one limitation: JavaScript orders integer-like object keys, such as `'2'`, before the others, so such a key's value is listed first whatever its place in the workflow. Two lanes whose names GitHub treats as one context are refused, so names are compared the way GitHub was observed to compare contexts: ignoring case and accents, with `ß` equal to `s` and trailing spaces trimmed. A status name cannot hold an emoji or any other character outside the Basic Multilingual Plane (a 4-byte character in UTF-8), which GitHub refuses, so a declaration with such a name is refused. The name stays stable for a lane. A promoted workflow must list its matrix keys in the same order for the names to match.

A pull request's statuses go on its head commit, and the description records the merge commit that was tested, such as `Passed [run 2026-11-19T233200Z-abcdef123-Xy7Kq2] (merge 0123456789ab)`, so shadow can tell base drift from a real mismatch. A description is at most 140 characters, GitHub's limit; a long cause is shortened, and the merge commit and the run id are always kept ([Run records and logs](#run-records-and-logs)).

When the configuration has `web`, a lane status that carries a run id also carries a Details link, `<web.url>/runs/<run id>`, to that run's page ([The run page](#the-run-page)); the `pending` status and the final one both do. A status with no run id (the `hugi` refusal, or a lane that failed before a VM booted) has no Details link, and neither does any status when `web` is unset.

## Running the coordinator

`hugi serve` is the coordinator: it polls GitHub for the enrolled repositories, runs each lane that lacks a verdict, and posts the lane's status as the Hugi GitHub App. It runs in the foreground until it is stopped, and is meant to run as a service ([Installing the service](#installing-the-service)). `--config <path>` names the configuration file as for `hugi config check`.

### What it does

When it starts, `hugi serve` checks its setup and exits 1, saying what to fix, if any check fails: no other `hugi serve` is running for this user (the lock file `~/.local/state/hugi/serve.lock`), the configuration loads ([Configuration](#configuration)), it has a `github_app`, the App's private key is readable as [Reporting to GitHub](#reporting-to-github) requires, and `tart` and `git` are found on its `PATH`. The refusal is written to stderr, which the service's output file keeps, and to the service log and the service state, which `hugi service status` reads; the lock refusal is the exception and leaves the state alone, since it belongs to the running service. Under launchd a refused start is retried every 10 seconds, and `hugi service status` shows each refusal but the lock's until it is fixed; the refusing process exits straight after writing it, so the `start` row shows it with the stale suffix (save for the instant before that process lets go of the lock). The kernel holds the lock while `hugi serve` runs and releases it when the process exits, however it exits, so a crash, a kill or a reboot leaves nothing to clean up. A second `hugi serve` started while one runs is refused, naming the running one's pid. `hugi service status` takes the lock for an instant to see whether it is free, so a start that finds the lock held tries up to 10 times in all, 20 ms apart, and is refused only if it is still held. The lock is macOS's, and `hugi serve` runs only on macOS, the host of its VMs.

It then deletes every VM whose name starts with `hugi-svc-`. Only `hugi serve` creates such VMs, and the lock lets one run at a time, so any it finds were left by a crash, a kill, a power loss, or a run whose VM could not be deleted. This startup sweep deletes each VM that `tart list` shows, and also each `hugi-svc-*` directory in tart's VM store that `tart list` no longer shows, such as one a cut-short `tart delete` left half removed. The VM store is `$TART_HOME/vms` when `TART_HOME` is set, and `~/.tart/vms` otherwise; a store that does not exist holds nothing to delete. The sweep deletes every VM through `tart delete` and removes no file itself. Reading the store, it skips an entry that is a file or a symlink; a symlink that `tart list` shows is deleted through tart like any listed VM, and tart removes only the link. A VM it cannot delete, or a store it cannot read, is logged as an error, and the service still starts. It never touches any other VM: `hugi run` names its VMs `hugi-run-*` and may run in the second guest slot while the service runs.

Then it loops:

1. **Poll.** Read every enrolled repository: the default branch head and the open pull requests the allowlist admits ([How it works](#how-it-works)). Polls start at least `poll_interval` seconds apart. A poll makes 4 GitHub API requests per repository and 2 more per admitted open pull request, all on the App installation's limit of 5,000 an hour; at the default interval of 60 seconds that covers roughly 39 admitted pull requests for one repository. Each run spends about 3 requests (a pull request's run reads the pull request again, then posts `pending` and its final status), and a refused declaration posts one status. The busiest hour in the service's log so far held 13 runs, about 40 requests, but nothing bounds the hour: runs go back to back, and a lane that fails fast allows many. A read GitHub refuses for its rate limit fails like any other read.
2. **Report refusals.** Post the `hugi` failure status for each commit whose lane declaration is refused and that does not have it yet.
3. **Run the first candidate.** Take the first lane in the queue that lacks a verdict and is not waiting (below), run it in a VM named `hugi-svc-<id>`, and post its status: `pending` with its run id when its VM is about to boot, then `success` or `failure` when it ends.
   - For a pull request, the run first reads the pull request again. If its head is no longer the commit the poll saw, or it has no current merge (it is closed, has a conflict, or GitHub has not computed its merge yet), the candidate is dropped with no status and no wait, and the next poll considers the pull request again. Otherwise the run resolves the merge commit again and reads the declaration, the lane's trigger and its `if:` at that merge, and the run uses that same merge ([ADR-0005](docs/decisions/0005-pull-requests-run-on-the-merge-commit.md)). A lane that merge no longer selects (it has no declaration, no longer declares the lane, or the lane's trigger or `if:` leaves it out) is dropped with no status and waits as after a run with no verdict (below); a declaration that merge refuses posts the `hugi` status instead.
   - A lane that cannot be read, or whose tools cannot be resolved, fails before a VM boots: it posts `failure` with no run id, because no run record exists.
4. **Next.** Once `poll_interval` has passed since the last poll started, go back to 1. Until then, take the next candidate from the last poll's queue. When no candidate is left, wait for the next poll.

The service runs one lane at a time. The queue is derived from GitHub's state at each poll, so a restart loses nothing: a lane whose run was cut short still lacks a verdict and runs again. Each run is recorded under the runs directory like a `hugi run` ([Run records and logs](#run-records-and-logs)), and its status description carries its run id for `hugi logs`. A run whose VM could not be deleted is logged as a warning that names the lane, the commit and the leaked VM, and its record names the VM; the next start's sweep deletes it.

Two kinds of trouble make a lane wait, so that it cannot hold up the lanes behind it:

- **No verdict.** A run with no verdict (its VM failed to boot, say, or its source could not be fetched) posts no final status, so the lane keeps the status it had: `pending` if that was posted when its VM was about to boot, or none. A failed read of the pull request at run start counts as a run with no verdict and waits; a pull request with no current merge is dropped without a wait, as above. A lane the poll selected but run start does not (its job's `if:` decides differently at run start, say, or a pull request's merge no longer selects it) is dropped with no status and logged once, and it waits as after a run with no verdict, since the next poll may select it again. When the merge really changed, the next poll no longer selects the lane, and the wait is forgotten. The lane runs again only after a wait of 5 minutes, which doubles after each further run with no verdict, up to an hour; the other candidates run meanwhile. A run whose VM run fails unexpectedly, a fault in Hugi itself, is stored as finished with no verdict and waits the same way; the fault is logged as an error that names the lane and the commit.
- **Unposted verdict.** When a final status cannot be posted, the service keeps the verdict and tries to post it again at each poll, instead of running the lane again. The lane is skipped while its verdict waits. The verdict is dropped once a poll reads that commit successfully through every event that reaches it (the default branch head and each pull request at that commit), with no pull request of its repository failing to read, and none of those events yields the lane; or once a poll reads its repository completely and that commit is no longer at the default branch head or any pull request's head, as happens to a pull request's old head after a push. A failed read keeps it, even when another event of the same commit reads without the lane. Only the reads of the lane's own repository count, so a fork and its upstream that are both enrolled and share a commit do not decide for each other. A `pending` status that cannot be posted is logged, and the run goes ahead.

A wait is forgotten on the same terms. Waits and unposted verdicts are kept in memory, so a restart clears them. A lane that stays waiting is logged at each run.

A read that fails at a poll (a repository, a branch head, a pull request) skips that commit until a later poll. The service logs each distinct failure once, when it first appears, and logs again when it clears; a failure Hugi does not expect, such as one caused by a bug, is logged as an error. Every `git` call the service makes has a deadline, so a hung fetch cannot stall the loop.

On SIGTERM or Ctrl-C the service stops taking work, interrupts the run in flight, deletes its VM, and exits. Run by hand, it waits up to four minutes for that, as an interrupted `hugi run` does. Under launchd it has less: the agent asks launchd to wait 60 seconds after SIGTERM before it kills the service, the most launchd allows from macOS 26.4. A run cut short can need up to 207 seconds to finish deleting its VM, a slow host's delete given room for a second attempt, so a kill can still leave the VM behind; the next start deletes it. Stop the service while `hugi service status` shows the run as `idle` before you `uninstall` it, and `tart delete` any VM the `leftover VMs` row lists after a stop. The interrupted run records no verdict, so its lane runs again after the restart. A run killed before it finished keeps its `running` record; retention treats it as stale once it is older than `runs.max_age_days`.

### The run page

When the configuration has `web`, `hugi serve` also serves a read-only page for each run, so a lane status's Details link opens that run's logs. It listens on `127.0.0.1` at `web.port` and on no other address. Something outside Hugi, such as a tailnet proxy, makes it reachable at `web.url`; Hugi does not check that it does. The page has no login and no way to change anything, and it serves every run in the runs directory, including runs started by hand with `hugi run`. Keep it on a private network that only the host's operators reach: like the rest of Hugi, the host exposes no public endpoint ([ADR-0001](docs/decisions/0001-github-never-schedules.md)).

The listener opens once the startup checks pass and the leftover VMs are swept, before the first poll, and closes as soon as the service starts to stop, dropping any open connection, so it never holds up a stop. A request is answered apart from the loop: an unexpected error while answering one is logged and answered `500` with no detail, and never reaches a run. When the port cannot be opened (another process holds it, say), the service logs the error, runs on without the page, and posts its statuses with no Details link, so a run page problem never stops verdicts. Fix the cause and restart the service, and pick a port nothing else uses: a process listening on all addresses at that port does not stop the page from opening.

It answers one kind of path, `/runs/<run id>`; a query string is ignored. The run id must be a run directory's whole name, as [Run records and logs](#run-records-and-logs) describes it, and name a directory, not a symbolic link, directly inside the runs directory. A request whose `Host` is not `127.0.0.1`, `localhost`, or `web.url`'s host (each with its port, if any) is answered `421`. A request that is not well-formed HTTP, such as an HTTP/1.1 request with no `Host`, is refused by the HTTP server before Hugi sees it, with a plain `400` and none of the headers below. Any other path, including one with a trailing `/` or an id that does not have that form, is answered `404` before anything else on disk is read. A run path answers `GET` and `HEAD`, and any other method `405` with `Allow: GET, HEAD`, before the run is looked up. Every answer is `text/html; charset=utf-8` and carries `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`, so a page runs no script and loads nothing from elsewhere.

A finished run's page shows, from its record and logs:

- **The verdict as a sentence.** A failed run states its cause, the record's `detail` (or its `reason` when it has none, as `hugi logs` does), with the first letter capitalised and a full stop added unless it ends in one, such as `Step 8 "Early host reads" failed with exit code 101.` A passed run says `Passed.` A run with no verdict says `No verdict:` followed by its cause, written the same way.
- **Its facts.** The lane's status name and repository, the head commit and, for a pull request, the merge commit that was tested, when it started, how long it took, and the lane's tools choice, when the record has one.
- **Every step, in the record's order,** each with its number, name, and outcome: `passed`, `failed`, `timed out`, `did not run` (skipped), or `resolved before the run` (a setup action with no log of its own). A failure or timeout that `continue-on-error` let pass reads `failed, continued` or `timed out, continued`, and an outcome the page does not know is shown as the record writes it. A step with a log opens to it; the open step may have none, as when its VM was lost, and then shows that it wrote no log. The step that explains the run, as [Run records and logs](#run-records-and-logs) defines it, is open, with its log showing its last line; when there is no such step, whatever the verdict, no step is open. Consecutive steps that did not run are folded into one row.

A run whose record is still `running` has no steps yet. Its page shows the lane, commit, start time, and tools choice when the record has one, and says that its record has not finished. While the run started less than 6 hours ago, the page asks the browser to reload every 30 seconds, with a `Refresh` header; after that it stops, because a run killed before it finished keeps its `running` record until retention deletes it. A run directory with no record is answered `200` and shown as left by a run that did not finish.

The page reads a run as `hugi logs` does and refuses what it refuses. A record `hugi logs` refuses (a symbolic link, not a regular file, unreadable, not a Hugi run record, or one that names another run) is answered `500` with the reason, giving paths relative to the runs directory. A step log that is missing, a symbolic link, not a regular file, or unreadable is reported in place of that step's log, and the rest of the page still shows. An unknown run id is answered `404`, which is also what a Details link gets once retention has deleted its run.

Logs are shown as text. A log longer than 1 MiB shows only its last 1 MiB, starting at the first whole line in it (or at the start of that 1 MiB when no line follows a line break in it), and says so. Bytes that are not UTF-8 show as replacement characters. Terminal escape sequences and control characters other than newline and tab are removed; a carriage return just before a line break is dropped, and one elsewhere in a line keeps only the text after it, as a terminal shows it. Every step's log is on the page, so a lane with many long logs gives a large page. Every value the page shows from a record or a log (step and status names, causes, outcomes, logs) is escaped as HTML, since a pull request can choose them.

### Installing a release

A release is a GitHub release of this repository, tagged `v<version>` with the version in `package.json`. It carries `hugi-darwin-arm64`, the binary for Apple silicon, and `SHA256SUMS`, the release shape Loom's installer reads. Pushing the tag runs `.github/workflows/release.yml`, which follows Loom's release recipe: it builds the binary on Linux with `loom build --release --target bun-darwin-arm64`, writes `SHA256SUMS`, and publishes the release. No other platform is released.

[`install.sh`](install.sh) is Loom's installer, rendered by `loom init --only install` and not edited by hand; `install.sh --help` prints its usage. It downloads the binary over HTTPS, checks it against `SHA256SUMS`, and moves it into place in one rename. On the Mac that runs the service:

```sh
script=$(curl -fsSL https://raw.githubusercontent.com/dbtlr/hugi/v0.6.0/install.sh) && printf '%s\n' "$script" | sh -s -- 0.6.0
```

Fetching the script before running it makes a failed fetch fail the command, where `curl … | sh` would exit 0 having installed nothing. Without a version, the script installs the latest release. `--dir` installs into another absolute directory than `~/.local/bin`, and `--unmanaged` installs a side copy, which is how to try a release before it replaces the live binary: `sh install.sh --unmanaged --dir "$PWD/try" 0.6.0 && ./try/hugi --version`.

The script never touches the service. A running service keeps the binary it started with until it next exits, when launchd starts the new one under the old unit. After installing, run the installed binary's `service install` with a `PATH` that finds tart and git, because `install` copies that `PATH` into the agent ([Installing the service](#installing-the-service)); a non-interactive caller sets it explicitly: `PATH=/opt/homebrew/bin:/usr/bin:/bin ~/.local/bin/hugi service install`. It restarts the agent on the new binary, interrupting a run in flight, whose lane runs again after the restart. Hugi has no self-update: to update, or to roll back a release that does not run, install the version you want and run `service install` again.

### Installing the service

`hugi service install` installs `hugi serve` as a launchd user agent and starts it; launchd restarts it whenever it exits. Run it from a built binary, a release one ([Installing a release](#installing-a-release)) or one you build (`bun run build`, then `dist/hugi service install`): Loom refuses to install a development run, and the agent runs the binary from the path it was installed from, so reinstall after moving it. `hugi service start`, `stop`, `restart` and `uninstall` do what they say. Restart the service after you change the configuration; `hugi serve` reads it once, when it starts.

The agent runs with the environment launchd gives it, not your shell's, with one exception: `install` copies the absolute directories of the `PATH` of the shell you run it from into the agent, so the service finds tart and git where that shell does. Relative and empty entries are left out, because launchd would resolve them against your home rather than where you ran `install`. `install` refuses, writing nothing, when the copied directories do not find both, so run it from a shell whose `PATH` does, and install again after you move either. If the agent still cannot find them, as after an upgrade, `hugi serve` refuses to start and says to run `install` again. The unit's `PATH`, output file and stop timeout reach an agent only through `install`: after upgrading Hugi from a version with the `path` configuration key, delete `path` from the configuration and run `hugi service install` again. The agent has no `HUGI_CONFIG`, `HUGI_CACHE_DIR`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` or `TART_HOME`, so it reads `~/.config/hugi/config.yaml`, keeps its runs and state under `~/.local/state/hugi`, caches clones under `~/.cache/hugi`, and uses tart's default VM store. On the service's host, leave those variables unset in your shell too, or set them to those same defaults; otherwise `hugi config check`, `hugi logs` and `hugi service status` read other files than the service does. The lock is the exception: it is always `~/.local/state/hugi/serve.lock`, whatever `XDG_STATE_HOME` says, because the startup sweep deletes `hugi-svc-*` VMs from the whole VM store, so a `hugi serve` started from a shell with another `XDG_STATE_HOME` must still find the running service's lock. A different `TART_HOME` is still a different VM store, so leave it unset.

The agent's stdout and stderr go to `~/Library/Logs/hugi/serve.log`, which nothing rotates. `hugi serve` writes little there besides a refused start's reason, and its log proper is the service log below. A start that stays refused adds its reason every 10 seconds, as launchd retries it, so fix the refusal; you may truncate the file at any time.

A launchd user agent starts only when its user's session starts. For the service to come back after a reboot, the host's user must log in automatically.

`hugi service status` reports whether the agent is installed and running, then the agent's unit file as a `unit` row, the output file's path as an `output` row, marked `(file missing)` until launchd first starts the service (an agent installed by an earlier version of Hugi has no output file, so the row stays so until you install again), and the service log's path as a `log` row, marked `(no records yet)` until a record is written. Once the agent is installed it adds these rows:

| Row | Shows |
| --- | --- |
| `run` | The lane in flight, as its status name, with its repository, commit and elapsed time since it was taken from the queue, marked `(preparing)` until its VM is about to boot (while a pull request is read again and its merge fetched, say); or `idle`. |
| `queue` | How many candidates the last poll found, and how many of them are waiting. |
| `last poll` | When the last poll ended, and `ok` or how many reads failed; a poll that failed as a whole counts as one. |
| `start` | When the service started, or why its last start was refused. |
| `leftover VMs` | `hugi-svc-*` VMs, listed with tart, found on your shell's `PATH`, when `status` runs, together with any `hugi-svc-*` directory in tart's VM store that `tart list` omits, such as a VM a cut-short delete left half removed, leaving out the run in flight's VM, which the state names, while the state is live (below); `none`; or why tart could not list them. |

Every row in the table but `leftover VMs` comes from the state the service writes at `$XDG_STATE_HOME/hugi/service.json`. It describes the last time a service wrote it, so it is live only while the `hugi serve` that wrote it still runs and holds the lock, whether launchd started it or you did: the lock is held, the lock file names the state's pid, and that process is alive. Otherwise `status` says those rows are stale.

Hugi's log goes to `~/Library/Logs/hugi/hugi.jsonl`, one JSON record per line, rotated at 10 MB with five old files kept. `hugi serve` writes nearly all of it; other commands add only their own log records. `hugi logs --service` prints its last 50 records as text; `--lines <n>` changes the count, and `--format json` prints the records as JSON. It reads no more than the log's last 4 MiB, which holds over 14,000 records of ordinary length; a record that begins before that point is left out, so very long records can make it print fewer than asked.

## Comparing verdicts with the hosted results

`hugi compare <owner/repo>` sets each lane's verdict beside the hosted result of the same lane at the same commit, so a person can judge whether the repository's verdicts are ready to be promoted ([Promoting a repository](#promoting-a-repository)). It reports and decides nothing. Each disagreement is listed with both sides' evidence; deciding why the two differ, a flake on either side or a real fidelity gap, is the reader's job.

```sh
hugi compare dbtlr/loomcli                       # the last 14 days, as a table
hugi compare dbtlr/norn-next --since 2026-11-20  # from that date
hugi compare dbtlr/loomcli --format json         # the same report, for agents
```

`--since` takes a date, `YYYY-MM-DD` (midnight UTC), or a time in ISO 8601 UTC ending in `Z`, and defaults to 14 days before now. `--format` is `table` (the default), `json`, or `jsonl`, the same JSON on one line. `--config <path>` names the configuration file as for `hugi config check`. The command reads everything through GitHub's API as the Hugi GitHub App, with the configuration's `github_app` and the App's private key ([Reporting to GitHub](#reporting-to-github)), so it runs where those are, normally the service's host. It stores nothing of what it reads: no cache and no clone, so it never waits on or holds up the service. Like every command, it adds its own records to the log. The repository need not be enrolled, only have the App installed.

### What it compares

**The commits it checks.** GitHub has no listing of statuses across commits, so the command reads the statuses of each commit it finds in the window: the default branch's commits since `--since`, and the head commits of the hosted `pull_request` runs created since `--since`. A listing of runs that GitHub truncates (it returns at most 1,000 runs per query) is split into shorter time ranges until none is, from its first page alone. A pull-request commit that GitHub started no run for in the window is therefore not checked, even if Hugi posted on it.

**Entries.** On each commit it checks, every lane status is one entry. A lane status is a status that the Hugi App posted and whose context has the `hugi / ` form of a lane's status name ([Reporting to GitHub](#reporting-to-github)); a status another writer posts under such a context is ignored. The bare `hugi` declaration status is not a lane status, and a commit that holds both is compared on its lane statuses. Contexts are matched as the poller matches them, and an entry takes the latest of the App's statuses for its context. Hugi's side of an entry is that status: `success` is a pass, `failure` a fail, and `pending`, or `error`, which Hugi never posts, no verdict. Its description carries the run id when the run has one, and, for a pull request, the first 12 characters of the merge commit its run tested. A status that names a merge commit came from a pull-request event, and one that does not came from a push to the default branch; that is the entry's **event**.

**Pairing a lane with its hosted job.** For each entry, the command reads the lane declaration and the lane's workflow file through GitHub's contents API at the commit the run read them at ([ADR-0005](docs/decisions/0005-pull-requests-run-on-the-merge-commit.md)): for a push, the commit itself; for a pull request, the merge commit Hugi tested, named by its 12-character prefix. It reads that merge commit first to learn whether GitHub still serves it. When GitHub does not, the entry is not comparable, because the head commit can declare the lane differently from the merge and would pair it with the wrong hosted job. A file GitHub does not have at that commit is an absence, not a failed read.

The **hosted runs** are the runs of that workflow file, for the entry's event, whose head is the commit: for a push, only runs on the default branch, never a tag push of the same commit. A commit can have several, as after a pull request is closed and reopened; all of them count. The command pools every attempt of every hosted run, using GitHub's list of all attempts' jobs, ordered by the run's creation, then its id, then the attempt, and drops a job that repeats one from an earlier attempt of the same run, with the same name, the same runner (or none) and the same end time: a rerun of other jobs carries this job's record into the new attempt that way, though a carried skipped job may show a new start.

The **lane's hosted name** is the name GitHub gives the lane's job and matrix row. It is the job's `name:`, or its id when it has none, with expressions expanded for the row as the lane reader expands them. When the job has a matrix and its name does not use the `matrix` context (a job with no `name:` never does), GitHub adds the values of the row's matrix keys after it in parentheses, comma-separated, in the order the workflow lists the keys, with booleans as `true` and `false`. A value that an `include` entry adds to an existing row is not added, and a row that an `include` entry adds on its own lists all its values. So norn's `hugi / platform` pairs with `determinism and filesystem (macOS ARM64)`, and Loom's `hugi / node_macos` with `node / macos-latest`. The **lane's jobs** are the pooled jobs that carry the lane's hosted name. When GitHub's reading of a job-level `if:` skips a matrix job, it does not expand the matrix and records one `skipped` job for the whole job. When the job's name does not use the `matrix` context, that job carries the name without the row's values, and for a lane of a matrix job it is one of the lane's jobs too. When the name does use the `matrix` context, GitHub records it unexpanded, in forms that vary, so such a skip is not paired and the entry is classed hosted name missing; no enrolled lane uses such a name today.

### How each entry is classed

Each entry falls into exactly one class. Read the rules in order; the first that applies decides.

1. **Not comparable, Hugi has no verdict**: the lane status is `pending` or `error`, because the run is in flight or ended with no verdict.
2. **Not comparable, tested merge gone**: the entry is a pull request's, and GitHub no longer serves the merge commit Hugi tested, so the lane's files cannot be read where the run read them.
3. **Not comparable, shared head**: the entry is a pull request's, and more than one pull request ran at the commit: among the pull requests GitHub lists for the commit, more than one has as its head branch the head branch of a hosted `pull_request` run at the commit. That covers a head that two pull requests share now or shared when their runs started, including one branch opened against two bases. Hugi posts one status per lane on a shared head ([ADR-0005](docs/decisions/0005-pull-requests-run-on-the-merge-commit.md)), and each pull request's hosted runs test its own merge, so the command cannot tell which runs to set beside it. GitHub's list of a commit's pull requests leaves out one that was closed without merging, so a head shared with such a pull request is not detected.
4. **Not comparable, lane not declared**: the files read do not name a lane with this status name, as when the declaration is absent or refused, or the lane's workflow file is absent.
5. **Not comparable, promoted**: the lane's workflow file is a Hugi workflow, which GitHub never runs.
6. **Not comparable, hosted name ambiguous**: one attempt holds more than one job with the lane's hosted name, as when a `name:` uses some matrix keys and not others, so the command cannot tell which row is the lane's.
7. **Agrees, Hugi fails while hosted passes, or Hugi passes while hosted fails**: one of the lane's jobs concluded `success` (a pass), or `failure` or `timed_out` (a fail). The first such job in the pool's order is the hosted result's job, and its conclusion is the **hosted result**; the lane's other jobs are listed beside it with their conclusions, so a rerun that turned a fail into a pass, or the reverse, is in view without changing the comparison.
8. **Selection differs**: one of the lane's jobs concluded `skipped`. A lane's job has no `needs` ([ADR-0004](docs/decisions/0004-lanes-declared-in-hugi-yaml.md#no-needs)), so GitHub skipped it by its reading of the job's `if:`: Hugi ran a lane that GitHub left out, which is a fidelity question even though no verdict differs.
9. **Not comparable, hosted unfinished**: a hosted run, or one of the lane's jobs, has not completed. Hugi often finishes first; run the report again later.
10. **Not comparable, no hosted run**: there is no hosted run. GitHub's trigger may have left the event out where Hugi's did not, or the run may have been deleted; the report cannot tell which.
11. **Not comparable, hosted cancelled**: one of the lane's jobs concluded `cancelled`, or no hosted run holds jobs and one was cancelled. Each job shows whether it got a runner: a job that did not has no steps and a `runner_id` of 0 or none.
12. **Not comparable, hosted name missing**: the hosted runs hold jobs, but none carries the lane's hosted name. The naming rule above missed GitHub's, the job's name differs between the commit read and the one GitHub ran, or GitHub skipped a matrix job whose name uses the `matrix` context (above).
13. **Not comparable, hosted other**: anything else, such as a completed run with no jobs because it awaits approval or failed to start, or a job that concluded `neutral` or `action_required`.

A pull request's two sides can test different merge commits when its base moved between their runs, and then a disagreement may be base drift and not a fault. For each pull-request disagreement, the command reads the log of the hosted result's job and takes the commit that the job's first `actions/checkout` step checked out: the full SHA that step prints after it runs `git log -1 --format=%H` (`--format='%H'` before `actions/checkout` v4.2.0, with the quotes in the output). It shows that commit beside the merge commit Hugi tested, compared by Hugi's 12-character prefix, and labels it a merge only when the step's `HEAD is now at` line names one (`Merge <head SHA> into <base SHA>`, as GitHub writes its merge commits); a job that checks out the head instead shows the head. It reads at most the log's first 64 MiB, and shows `unknown` when GitHub no longer keeps the log or that much of it names no checkout ([ADR-0005](docs/decisions/0005-pull-requests-run-on-the-merge-commit.md)). An agreement on a pull request is not checked this way, because reading a log for every agreement would cost one request each: it can rest on two different merge commits, so a pull request's agreement says that both sides gave the same verdict for the change, not that they tested the same code.

The report does not see a lane that Hugi left out while GitHub ran it, because such a lane has no Hugi status, nor can it tell that case from a commit Hugi never reached: Hugi runs only the heads it polls. [ADR-0004](docs/decisions/0004-lanes-declared-in-hugi-yaml.md#events) lists the known ways Hugi's trigger reading can leave out a lane GitHub runs. After promotion, such a lane shows itself: its required status never arrives and the merge waits.

### The report

The table lists, for each lane by status name in order, how many entries fell into each class, with the not-comparable count broken down by reason. Below it come the entries a reader must look at, in this order: Hugi passes while hosted fails, then Hugi fails while hosted passes, then selection differs, then no hosted run, then hosted name ambiguous, then hosted name missing, then hosted other. Within each group the newest Hugi status comes first, then by status name, then by commit. Each entry shows the commit; the event, with the pull request's number when GitHub links the run or the commit to one, otherwise the run's head branch, otherwise `unknown`; the commit the files were read at; for a pull-request disagreement, the commit each side tested; Hugi's state, run id and Details link, as the status carries them; and the hosted result and its job's URL, or the lane's jobs and runs that decided its class, with the other jobs beside it.

`--format json` carries the same content: the window, as its start and the time the command ran, the per-lane counts, and one object per entry, the listed groups first in the order above and then the rest by status name, newest status first, then by commit. Each object holds its class as one of `agrees`, `hugi_fails`, `hugi_passes`, `selection_differs` and `not_comparable`, its reason when not comparable as one of `hugi_no_verdict`, `tested_merge_gone`, `shared_head`, `lane_not_declared`, `promoted`, `hosted_name_ambiguous`, `hosted_unfinished`, `no_hosted_run`, `hosted_cancelled`, `hosted_name_missing` and `hosted_other`, and both sides' evidence.

The command shares an hourly limit of GitHub API requests with the service: the limit belongs to the App installation the repository is on, 5,000 an hour for Hugi's ([Running the coordinator](#running-the-coordinator)). It spends one request per commit it checks and one per page of each listing, including the listings of open pull requests that keep the reserve current; per entry, one for each commit and file it reads (the merge commit, the declaration and each workflow file the declaration names, each read once per commit and shared by that commit's entries), one for the commit's runs of every workflow (read once per commit and event, and shared by its entries), one for each of the lane's runs' jobs and, for a pull request, one to list the pull requests the commit belongs to, which gives its number and shows a shared head; and one log per pull-request disagreement. For a busy repository, 14 days can come to 2,000 or 3,000 requests, more than the service may be able to spare in an hour. Nothing carries over between runs, so a later `--since` is then the way to a smaller report.

So that the service's polls keep their budget at the load they have while it runs, the command holds back, before each request, what the service needs until the limit resets: its poll cost, 4 requests per enrolled repository on the same installation and 2 per open pull request of those repositories that the allowlist admits, per `poll_interval`, over the time left before the reset in GitHub's latest response, plus 500. It counts the admitted pull requests from a listing of each such repository's open pull requests, at the start and again every `poll_interval` while it runs, as the service's own polls do, and works the reserve out again after each count and whenever GitHub reports a new reset time. The 500 covers what the reserve does not count. It covers the requests the service's runs spend, which re-read pull requests and post statuses ([Running the coordinator](#running-the-coordinator)), about 3 per run (13 runs, about 40 requests, in the busiest hour of the service's log so far), which nothing bounds, since runs go back to back and a lane that fails fast allows many an hour. What is left of it is the only cover for growth: for pull requests admitted between two counts, and for any admitted after the command ends, before the limit resets. A run that ends near the reserve therefore leaves the service short if more than a few pull requests are admitted in the rest of that hour. It stops before the remaining requests GitHub reports fall below the reserve, and exits 1, naming the time the limit resets.

The command exits 0 whenever it produces a report, whatever the report holds. It exits 1, saying why, when it cannot produce one: the configuration cannot be loaded or has no `github_app`, the App is not installed on the repository, it lacks a permission the report needs, which the message names (Actions: read, for the hosted runs, jobs and logs), a read fails or is refused, GitHub truncates a listing of runs that the command cannot narrow (a commit's runs, or a time range of the window too short to split), or it reaches the service's reserve. A report built from partial reads would look like evidence it is not, so it prints none. It exits 2 for a usage error: a missing or malformed repository, an unknown option, a `--since` that does not parse or lies in the future, or an unknown `--format`.

## Promoting a repository

Promotion makes a repository's lane statuses required checks and moves the lanes' jobs into a Hugi workflow, so GitHub no longer runs them ([ADR-0004](docs/decisions/0004-lanes-declared-in-hugi-yaml.md#promotion)). It is a person's decision, made from the comparison report ([Comparing verdicts with the hosted results](#comparing-verdicts-with-the-hosted-results)); no count of matching commits triggers it. After it, a promoted lane has no hosted result to compare with, and the repository's merges wait for Hugi. The fallback below is the way back when Hugi cannot give them its verdicts.

The steps below change a branch's required checks with `gh api`, which needs an admin of the repository. They use these values:

| Value | What it is |
| --- | --- |
| `repo` | The repository, as `owner/name`. |
| `branch` | Its default branch, the one branch protection guards. |
| `app` | The Hugi App's id, `github_app.app_id` in the configuration ([Configuration](#configuration)). |
| `15368` | GitHub Actions' App id, which posts the hosted jobs' checks. |

Each required check is pinned to the App that must post it, so a status of the same name from anyone else does not satisfy it. A lane's required check is its status name ([Reporting to GitHub](#reporting-to-github)); its hosted job's check is the lane's hosted name ([What it compares](#what-it-compares)). The examples use Loom, `dbtlr/loomcli`, whose `node_macos` and `bun_macos` lanes post `hugi / node_macos` and `hugi / bun_macos` and whose hosted jobs are named `node / macos-latest` and `bun / macos-latest`.

`PATCH …/required_status_checks` replaces the whole list of required checks, so each change reads the list, edits it, and writes it back. Keep the list read before the first promotion: it is what the repository required before Hugi did.

### Before you promote

- **The report supports it.** Every disagreement in the comparison report has an explanation.
- **An outage alert is live.** Someone is told when the service is down or its polls stop completing, because a promoted repository's pull requests cannot merge while Hugi gives no verdicts.
- **The fallback has been rehearsed** ([Rehearsing the fallback](#rehearsing-the-fallback)).
- **The lane runs on every pull request.** Its `if:` and its Hugi workflow's `on:` block must not leave it out of any pull request, and the Hugi workflow drops any path filter on pull requests. A required status that is never posted blocks the merge.
- **The lane's job runs only for pushes and pull requests.** A job that GitHub also runs for a tag push, a schedule, or a manual dispatch is split first, so that moving the verification job leaves those events' jobs in GitHub's workflow ([ADR-0004](docs/decisions/0004-lanes-declared-in-hugi-yaml.md#promotion)).
- **Every author whose pull requests must merge is on the allowlist.** Hugi runs no pull request from an author the allowlist does not admit, so such a pull request never gets the lane's status and cannot merge. The allowlist takes only user logins, so a bot such as Dependabot (`dependabot[bot]`) cannot be admitted: its pull requests must merge another way, such as by carrying their changes into a pull request from an admitted author.

### Promote

Require the statuses first, then merge the commit. In shadow Hugi already posts each lane's status on every pull request the lane runs for, so requiring it blocks nothing there, and the promotion commit's own pull request then cannot merge until Hugi passes the lanes from the Hugi workflow it adds. A lane whose GitHub workflow still filters pull requests by path is the exception: until the promotion commit merges, a pull request outside its paths gets no status and waits.

1. Read the required checks. Before the first promotion, also keep a copy as `required-checks-before.json`; a promotion that ends a fallback leaves that copy as it is.

   ```sh
   repo=dbtlr/loomcli branch=main app=<github_app.app_id>
   gh api "repos/$repo/branches/$branch/protection/required_status_checks" > required-checks-now.json
   cp required-checks-now.json required-checks-before.json   # the first promotion only
   ```

2. Write the list back with each lane's status added, pinned to the Hugi App, and each lane's hosted check removed, since the promotion commit stops GitHub from running it. Before a first promotion the list usually names no hosted macOS check, as Loom's does not, and the removal changes nothing; after a fallback it removes the checks the fallback added:

   ```sh
   jq --argjson app "$app" '{strict, checks: (
     [.checks[] | select(.context | IN("node / macos-latest", "bun / macos-latest") | not)] + [
     {context: "hugi / node_macos", app_id: $app},
     {context: "hugi / bun_macos", app_id: $app}])}' required-checks-now.json |
     gh api -X PATCH "repos/$repo/branches/$branch/protection/required_status_checks" --input -
   ```

3. Read the list back and check that it holds each lane's status with the App's id:

   ```sh
   gh api "repos/$repo/branches/$branch/protection/required_status_checks" --jq '.checks[] | "\(.context) \(.app_id)"'
   ```

4. Merge the promotion commit that ADR-0004 describes. It moves each lane's job into a Hugi workflow under `.github/hugi/`, drops the job from the `needs` of any job that lists it, rewrites or drops the expressions in those jobs that read the moved job's `result` or `outputs` (which would otherwise read an empty value on every run), and repoints `.github/hugi.yaml` at the Hugi workflow. Its pull request runs no hosted macOS job, because a `pull_request` run uses the workflow the pull request brings; Hugi's statuses on it are the first proof that Hugi reads the Hugi workflow.

### Outage or slow run

A pull request waiting on a required Hugi status is either queued behind other runs or waiting on a Hugi that has stopped. `hugi service status` on the host tells them apart. The service polls only between runs ([What it does](#what-it-does)), so while a lane runs, `last poll` grows as old as the run is long; judge it against the `run` row.

| You see | It means |
| --- | --- |
| The agent is running, and `run` shows a lane whose elapsed time is within what that lane usually takes | Slow. The service is working through its `queue`; the commit's status turns `pending`, with a Details link to its run page, when its run starts. |
| The status is `pending`, and `run` shows that lane | Slow. The run is in flight. Its run page is no proof of that: a run's page shows no steps until it finishes, and a run killed before it finished keeps the same unfinished page. |
| The agent is not running, or `start` shows a refused start | Outage. Fix the cause ([Installing the service](#installing-the-service)), or fall back. |
| `run` is `idle` and `last poll` is several `poll_interval`s old, or `last poll` reports failed reads poll after poll | Outage. The service has stopped polling, or cannot see the repository. `hugi logs --service` shows why. |
| The host cannot be reached at all | Outage. |
| Every run of a lane fails at a Hugi step, such as Install tools, while the hosted job passes | Not an outage, but Hugi's fault: the lane's verdicts are wrong. Fall back if the fix will take longer than merges can wait ([Golden image](image/README.md)). |

The outage alert fires when the agent stops running or its polls stop completing; since a run holds the next poll back, it allows for the longest lane's run before it counts polls as stopped. Fall back when the cause will take longer to fix than the repository's merges can wait; a restart that brings the service back needs no fallback.

### Fall back

The fallback reverses promotion in two changes, settings first ([ADR-0004](docs/decisions/0004-lanes-declared-in-hugi-yaml.md#promotion)).

1. Swap the required checks: remove each promoted lane's status and require its hosted job's check in its place, pinned to GitHub Actions. Pull requests can then merge only once the hosted macOS jobs pass, so macOS verification stays a merge gate.

   ```sh
   gh api "repos/$repo/branches/$branch/protection/required_status_checks" |
     jq '{strict, checks: ([.checks[] | select(.context | startswith("hugi / ") | not)] + [
       {context: "node / macos-latest", app_id: 15368},
       {context: "bun / macos-latest", app_id: 15368}])}' |
     gh api -X PATCH "repos/$repo/branches/$branch/protection/required_status_checks" --input -
   ```

2. Merge the reverse commit: it moves each job back from the Hugi workflow into GitHub's workflow, restores it to the `needs` it was dropped from and the expressions that read its result, and repoints `.github/hugi.yaml` at GitHub's workflow. Its own pull request runs the restored hosted jobs, because a `pull_request` run uses the workflow the pull request brings, so it can meet the new requirement and merge.
3. Each other open pull request gets its hosted jobs at its next `pull_request` event, such as a push, an update from the default branch, or a close and reopen. A commit on the default branch starts no run for them.

Ending the fallback is a promotion again, from [Before you promote](#before-you-promote). Its step 2 also removes the hosted checks the fallback added, since the promotion commit's pull request runs no hosted macOS job and would wait for them forever.

### Rehearsing the fallback

Rehearse both settings changes once on a repository in shadow, before its first promotion. In shadow the hosted jobs still run and Hugi already posts the lanes' statuses, so requiring either set blocks nothing that would not arrive, except, as in [Promote](#promote), on pull requests outside a path-filtered lane's paths.

1. Open a test pull request from an author the allowlist admits. Leave it unmerged.
2. Run steps 1 to 3 of [Promote](#promote), which save the list. The pull request's merge box lists each lane's status as required, and the pull request cannot merge until Hugi posts them.
3. Run step 1 of [Fall back](#fall-back), then push a commit to the pull request (an empty one will do). The hosted jobs had already passed on the old head, so without the push they would satisfy the new requirement at once and show nothing. The merge box now lists the hosted jobs' checks as required instead, and the pull request cannot merge until they pass.
4. Write back the saved list, and read it back to check it matches:

   ```sh
   jq '{strict, checks}' required-checks-before.json |
     gh api -X PATCH "repos/$repo/branches/$branch/protection/required_status_checks" --input -
   gh api "repos/$repo/branches/$branch/protection/required_status_checks" | jq -S '{strict, checks}' |
     diff <(jq -S '{strict, checks}' required-checks-before.json) - && echo restored
   ```

5. Close the test pull request.

At each step, `gh pr view <number> -R "$repo" --json mergeStateStatus` reads `BLOCKED` while a required check is missing or running and `CLEAN` once all have passed (`BEHIND` instead when the branch protection requires up-to-date branches and the default branch has moved on).

The reverse commit cannot be rehearsed this way, because it needs a promoted job to move back; its first pull request is its proof, which is why the settings swap comes first and keeps macOS verification required while it merges.

## Documentation

- [Architecture decisions](docs/decisions/README.md): the decisions that bind the design, starting with [GitHub never schedules](docs/decisions/0001-github-never-schedules.md), [verification only](docs/decisions/0002-verification-only.md), and [one throwaway VM per run](docs/decisions/0003-one-throwaway-vm-per-run.md).
- [Glossary](docs/glossary.md): the terms Hugi uses for lanes, runs, verdicts, and authority.
- [Supported actions](docs/supported-actions.md): accepted setup inputs, toolchain mappings, and documented no-ops.

## License

[MIT](LICENSE)
