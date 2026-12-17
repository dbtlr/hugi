# Supported actions

Check each `uses` step in your job against this list before you [try Hugi](getting-started.md).
Hugi maps actions to supported operations. It does not download and run arbitrary actions.

## Action mappings

| Action | Accepted inputs | What happens |
| --- | --- | --- |
| `actions/checkout` | `persist-credentials` | The first checkout populates the empty workspace at depth one, with a detached head and no tags. Later checkouts do nothing. Hugi never persists credentials. |
| `actions/setup-node` | `node-version`, `cache`, `cache-dependency-path` | Requires a [Node version](reference/tools.md#version-rules). Cache accepts `pnpm`, `npm`, or `yarn`. Hugi records the cache settings without reading the path. |
| `oven-sh/setup-bun` | `bun-version`, `bun-version-file` | Requires exactly one version source. Omitting both would select `latest`, which Hugi rejects. |
| `pnpm/action-setup` | `version` | Uses an explicit pin or the [root package manifest](reference/tools.md#repository-files). Conflicting pins fail. |
| `Swatinem/rust-cache` | None | Does nothing. The image includes warm Rust caches. |
| `actions/upload-artifact` | `name`, `path`, `if-no-files-found` | Requires `path`. The policy accepts `warn`, `ignore`, or `error`. Hugi [publishes nothing](decisions/0002-verification-only.md). |
| `jdx/mise-action` | [Version 5 inputs](reference/mise-action.md) | Runs at its own step in the guest. Incompatible with `tools: mise`. |

Hugi ignores case in `owner/repo`. The ref after `@` must be nonempty
and contain no whitespace or second `@`. Except for the mise action, Hugi
accepts tags, branches, and SHAs without checking the target revision.

Any unlisted input fails resolution, even on an action that does nothing.
This includes `node-version-file`. Local actions, Docker actions, action
subdirectories, other checkout sources, and credential inputs are unsupported.

## Differences that can change a verdict

- Hugi skips artifact path checks. With `if-no-files-found: error`, GitHub can fail a missing artifact that Hugi accepts. The report notes the skipped check.
- Hugi uses warm package caches. With caching enabled, GitHub can fail when `cache-dependency-path` matches no file. Hugi only records the path. Without caching, it marks the path unused.
- The [mise action](reference/mise-action.md#differences-from-github) can use a different mise version or reach a GitHub rate limit.

## Resolution failures

Hugi checks the whole plan before boot. A bad action fails the lane.
The error identifies the step number, name, reference, and reason.
Conflicting pins identify both versions and their sources. A source access
failure gives no verdict. A missing or invalid required file fails the lane.

The [resolver](../src/toolchain/resolver.ts) reads repository files at the
same commit as the workflow. It returns unique `tools` in first-use order,
an `actions` entry for each action, and `notes`. A failure returns no partial
plan. `UnsupportedActionError` is a subtype of `ToolchainResolutionError`.

[Workflow syntax](reference/workflows.md) · [Tool sources](reference/tools.md) · [Add an action](contributing.md#add-an-action)
