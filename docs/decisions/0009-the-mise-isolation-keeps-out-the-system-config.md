---
type: adr
title: ADR-0009 - Hugi's mise isolation keeps out the system config
description: The isolation that keeps mise configs outside the workspace from loading also points mise's system config at Hugi's empty directory, in place of /etc/mise. It applies to the environment of the workflow tools alone and to a jdx/mise-action step's own commands.
status: accepted
created: 2026-12-22
modified: 2026-12-29
---
# ADR-0009 - Hugi's mise isolation keeps out the system config

This record amends [ADR-0007](0007-a-workflow-installs-tools-from-its-mise-config.md) in one place and [ADR-0008](0008-a-config-pinned-tool-wins-over-the-image-default.md) in two. It changes nothing else that either decides:

- ADR-0007 isolates a `jdx/mise-action` step's own commands with `MISE_CEILING_PATHS`, `MISE_CONFIG_DIR`, and `MISE_GLOBAL_CONFIG_FILE`, and fails the step when its environment sets one of them. This record adds `MISE_SYSTEM_CONFIG_DIR` and `MISE_SYSTEM_CONFIG_FILE` to both. It also fails the step when its environment sets `MISE_SYSTEM_DIR`, mise's older name for the system config directory, because `MISE_SYSTEM_CONFIG_DIR` overrides it.
- ADR-0008's Decision gives the isolation of the environment of the workflow tools alone as the same three variables. That isolation now sets the same five.
- ADR-0008 accepts as a limit that the isolation does not keep out mise's system config. That limit no longer holds.

## Context

mise reads a system config from `/etc/mise`: `config.toml`, `mise.toml`, `conf.d/*.toml`, and their variants. It also reads `miserc.toml` there, before any config file, and that file can change which config files load. The golden image writes none. An image that pinned a tool there would make that tool look like a workflow tool in the environment of the workflow tools alone, and a config pin of it would lose to the image's.

GitHub's runner has no config outside the repository (ADR-0007), so a `jdx/mise-action` step sees no system config there.

## Decision

The isolation sets `MISE_SYSTEM_CONFIG_DIR` to the same empty directory as `MISE_CONFIG_DIR`, and `MISE_SYSTEM_CONFIG_FILE` to a `system.toml` in it that does not exist. mise takes the file in place of the directory's config files when the variable is set, but it still reads `miserc.toml` from the directory. So the isolation sets both: the directory keeps out `miserc.toml`, and the file keeps an inherited file from loading.

The first tool environment still reads the system config. A tool it pins is an image default, as a tool in the image's global config is. [ADR-0011](0011-where-the-mise-isolation-ends.md) amends this: it lists every mise command that still reads the system config.

## Considered options

- **Honor a step's own value of these variables.** The value would replace the isolation, so a system config could reach the step's commands. ADR-0007 already fails a step that sets a variable the isolation replaces, because Hugi cannot both isolate the step and promise GitHub's result.
- **Set only `MISE_SYSTEM_CONFIG_DIR`.** On the golden image's mise, 2026.12.5, it alone kept out every config file in `/etc/mise`. But a `MISE_SYSTEM_CONFIG_FILE` the environment already holds would still load its file.
- **Set only `MISE_SYSTEM_CONFIG_FILE`.** It alone kept out the same config files, but mise still read `miserc.toml` from `/etc/mise`.

## Consequences

A `jdx/mise-action` step whose environment sets `MISE_SYSTEM_CONFIG_DIR`, `MISE_SYSTEM_CONFIG_FILE`, or `MISE_SYSTEM_DIR` now fails, and the failure is Hugi's own. [ADR-0011](0011-where-the-mise-isolation-ends.md) amends this: so does a step whose environment sets `MISE_CONFIG_FILE`.
