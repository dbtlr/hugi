# The mise action

Hugi runs `jdx/mise-action` in the guest at the workflow step that names it.
The step uses the repository configuration without the image configuration.
The lane must use the default [tool source](tools.md).

Hugi accepts `v5`, `v5.<minor>.<patch>` from `v5.3.0` onward, or a 40-character
commit SHA. It models v5.3.0 for all three forms. It cannot identify the
release behind a moving tag or SHA.

## What the step does

Hugi checks for conflicting workflow pins. If installation is enabled, it
uses the locked form when a mise lockfile exists.

```sh
mise install --locked
```

Without a lockfile it uses the regular form.

```sh
mise install
```

By default, the step exports variables and paths. Workflow tool directories
come before mise shims. Later steps can read the repository configuration.
If a command on the new path conflicts with a different installation of a
workflow tool, the step fails. The order could differ on GitHub.

## Inputs

Boolean values accept `true`, `True`, `TRUE`, `false`, `False`, or `FALSE`.
Hugi validates even unused inputs. Unknown inputs fail.

| Input | Effect |
| --- | --- |
| `install` | Defaults to `true`. Installs the tools from the repository configuration. |
| `reshim` | Defaults to `false`. Set it to `true` to regenerate shims. |
| `experimental` | Defaults to `false`. Set it to `true` to request experimental mise features. |
| `env`, `export_path`, `add_shims_to_path` | Default to true. `env` exports variables. With `export_path` it also exports paths. The shim option adds shims behind workflow tools. |
| `monorepo` | Defaults to `true`. With this setting, installation fails if the configuration sets `monorepo.config_roots`. |
| `install_args` | Space-separated tool names only. No versions, `@`, leading hyphens, tabs, line breaks, quotes, or backslashes. |
| `working_directory` | Defaults to the workspace root. A relative path inside the workspace can start with `./`. Parent traversal is invalid. |
| `log_level` | Defaults to `info`. Supplies `MISE_LOG_LEVEL` when the step leaves it unset or empty. |
| `mise_env` | Sets `MISE_ENV` when supplied. |
| `version` | Must match the guest version after stripping a leading `v`. A mismatch or failed version check fails the lane even with `continue-on-error`. |
| `cache`, `cache_save`, `cache_save_post`, `cache_key`, `cache_key_prefix` | No cache operation. The image contains mise installs. |
| `cache_max_age_days` | No effect. Requires a nonnegative integer. |
| `cache_restore_retry_budget`, `cache_save_retry_budget` | No effect. Require a duration such as `60s`, `2m`, or `0s`. |
| `minimum_release_age` | No effect. Accepts whole seconds or whole units `y`, `mo`, `w`, `d`, `h`, `m`, or `s`, such as `1d12h`. ISO dates fail. |
| `auto_update`, `fetch_from_github` | No download. Hugi uses the image's mise. |
| `mise_toml`, `tool_versions`, `mise_dir`, `install_dir`, `plugins`, `bootstrap_skip`, `bootstrap_args`, `sha256` | Must be empty. |
| `bootstrap`, `wings_enabled`, `persist_github_token` | If supplied, must be false. |
| `github_token` | Refused. The guest receives no token. |

## Differences from GitHub

- GitHub can download a newer eligible mise release. Pin `version` to detect a mismatch.
- With caching enabled, an invalid Handlebars `cache_key` can fail on GitHub alone.
- A guest without a token can hit GitHub's anonymous rate limit.
- Hugi refuses `MISE_CEILING_PATHS`, `MISE_CONFIG_DIR`, `MISE_CONFIG_FILE`, `MISE_GLOBAL_CONFIG_FILE`, `MISE_SYSTEM_CONFIG_DIR`, `MISE_SYSTEM_CONFIG_FILE`, and `MISE_SYSTEM_DIR` in the step's environment before the action's first command. Hugi sets or overrides them to keep the image's mise config out of the step. Even `continue-on-error` cannot suppress this failure.
- Hugi refuses `SHELLOPTS`, `IFS`, `POSIXLY_CORRECT`, `POSIX_PEDANTIC`, `TMOUT`, and `BASH_FUNC_*` before the action's first command. Even `continue-on-error` cannot suppress this failure. Set them only on command steps that need them. `BASH_ENV` and `ENV` still reach mise.

## Exported variables

The action exports through `GITHUB_ENV`. A name such as `FOO-BAR` works.
Names such as `A=B` and `C<<D` can break the file format. A leading `=`
causes `Value cannot be null. (Parameter 'name')`. Earlier entries still
apply. Later ones do not. With `A=B` the reader can set `A` to `B<<` plus
the toolkit delimiter before it fails.

Expressions cannot read the action's `versions` or `cache-hit` outputs.
See [workflow limits](workflows.md) and [ADR-0007](../decisions/0007-a-workflow-installs-tools-from-its-mise-config.md).
