# Tool sources and versions

Hugi resolves **workflow tools** from [setup actions](../supported-actions.md)
and root Rust toolchain files. It installs them before workflow steps.
The golden image supplies default versions and caches.

## Choose a source

| Source | When the repository's mise configuration applies |
| --- | --- |
| `workflow` (default) | Hugi ignores the repository configuration unless the job runs the mise action. |
| `mise` | Hugi installs from the root configuration immediately after checkout. |
| [`jdx/mise-action`](mise-action.md) | The action installs at its own position in the workflow. Keep the source set to `workflow`. |

For example, a manual run can opt in to the repository configuration.

```sh
hugi run ./ main ci.yml:test --tools mise
```

The coordinator takes the same choice from each [lane declaration](lanes.md) entry.

```yaml
lanes:
  - workflow: ci.yml
    jobs: [test]
    tools: mise
```

The `mise` choice requires a checkout step and excludes the mise action.
A conflict between the repository and workflow pins fails the lane.
The error names the tool, versions, and file. The tool source does not change
the lane's identity or status name.

## Tool environment

After **Install tools**, Hugi computes the environment outside the workspace.

```sh
mise env --json
```

Steps use tool binaries directly. They retain version variables such as
`MISE_NODE_VERSION` and tool variables such as `RUSTUP_TOOLCHAIN`.
Hugi sets `MISE_IGNORED_CONFIG_PATHS` to the workspace. A workflow or
step can override it. [Command files](workflows.md#command-files) can
add directories before the existing path.

With `tools: mise`, **Install tools from mise config** reads the root
configuration after checkout. It disables the mise lockfile. Later steps
search workflow tool directories first, then the configuration's path,
then the rest. Workflow tool variables override configuration variables.
Configuration variables override image defaults.
Image defaults come from the image's global and system mise configuration.
A tool from either file does not become a workflow tool.

For this install, Hugi excludes `BASH_ENV`, `ENV`, `SHELLOPTS`, `IFS`,
`POSIXLY_CORRECT`, `POSIX_PEDANTIC`, `TMOUT`, and `BASH_FUNC_*` from
the workflow environment. See [ADR-0006](../decisions/0006-a-lane-chooses-where-its-tools-come-from.md)
and [ADR-0008](../decisions/0008-a-config-pinned-tool-wins-over-the-image-default.md).

## Version rules

Hugi accepts numeric pins, including `22`, `22.23`, and `v22.23.2`.
Prerelease suffixes need a digit, as in `1.2.0-rc.1`.
Build metadata is allowed. Its digits cannot pin a prerelease.
Moving aliases and ranges such as `latest`, `lts/*`, `22-nightly`, `x`,
`22.x`, `^22`, and `>=22` fail.

Two different version strings conflict even if their ranges overlap.
Hugi installs identical pins once.

## Repository files

### Bun

`bun-version-file` is a repository-relative path. A leading `./` is valid.
Parent traversal is invalid. The file must contain exactly one Bun entry
and one version for it. Comments and other tools have no effect.

```text
bun 1.4.4
```

### pnpm

Hugi reads the root `package.json` even when the action specifies `version`.
Without an explicit version, it uses the pnpm version from
`devEngines.packageManager` if available, then `packageManager`.
The former takes precedence without validating the latter.

A `packageManager` pin looks like `pnpm@12.16.1`. Hugi strips a Corepack
integrity suffix such as `+sha512.abcdef1234` before comparison and installation.
An explicit pin can stand alone if the file or field is absent. An invalid
manifest or applicable field fails. A mismatch with the explicit version
gives `Multiple versions of pnpm specified`.

### Rust

Every lane checks for Rust pins at the repository root. `rust-toolchain`
wins over `rust-toolchain.toml`. Only the selected file is parsed.
A bad file fails without a second attempt.

The legacy file accepts a one-line channel with an optional final newline
or TOML. The `.toml` file accepts only TOML.

```toml
[toolchain]
channel = "1.97.1"
```

Numeric pins and dated channels such as `nightly-2026-10-01` are valid.
Bare `stable`, `beta`, `nightly`, and missing or malformed channels fail.
The report notes the selected file. Guest rustup handles components and profiles.
