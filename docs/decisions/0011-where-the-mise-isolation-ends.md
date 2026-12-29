---
type: adr
title: ADR-0011 - Where Hugi's mise isolation ends
description: Hugi's mise isolation covers the environment of the workflow tools alone and a jdx/mise-action step's own commands, and every other mise command still reads the image's global and system configs. A jdx/mise-action step also fails when its environment sets MISE_CONFIG_FILE.
status: accepted
created: 2026-12-29
modified: 2026-12-29
---
# ADR-0011 - Where Hugi's mise isolation ends

This record amends [ADR-0007](0007-a-workflow-installs-tools-from-its-mise-config.md) in two places and [ADR-0009](0009-the-mise-isolation-keeps-out-the-system-config.md) in two. It changes nothing else that either decides:

- ADR-0007, as ADR-0009 amends it, lists the variables that a `jdx/mise-action` step's environment cannot set. This record adds `MISE_CONFIG_FILE`. ADR-0009's Consequences name the variables that it added to that list, and `MISE_CONFIG_FILE` now joins them.
- ADR-0007 accepts as a limit that steps after a `jdx/mise-action` step still read the image's global config. They also still read the system config.
- ADR-0009's Decision names one mise command that still reads the system config, the first tool environment. This record names them all.

## Context

`MISE_CONFIG_FILE` is mise's older name for `MISE_GLOBAL_CONFIG_FILE`. mise reads it only when `MISE_GLOBAL_CONFIG_FILE` is unset or empty. The isolation sets `MISE_GLOBAL_CONFIG_FILE`, so mise ignored the file that a step named with the older name. GitHub's runner loads that file. The step could then pass with other tools than on GitHub, and nothing said so.

ADR-0009 gives the scope of the isolation only in its description. Its Decision names one command outside that scope, so a reader could take every other mise command to be inside it.

## Decision

A `jdx/mise-action` step whose environment sets `MISE_CONFIG_FILE` fails before it runs a command. The failure names the variable, and it is Hugi's own.

The isolation applies in two places:

- The environment of the workflow tools alone ([ADR-0008](0008-a-config-pinned-tool-wins-over-the-image-default.md)).
- A `jdx/mise-action` step's own commands, except the `mise bin-paths` that lists the workflow tools' directories. The step does not pass the isolation's variables on to later steps.

Every other mise command in the guest still reads the image's global config and mise's system config, `/etc/mise`:

- "Install tools", the first tool environment, and each `mise bin-paths` for the workflow tools.
- "Install tools from mise config", which also reads the repository's config.
- mise in a `run:` step, called by name or through a shim, before or after a `jdx/mise-action` step.

A workflow that sets mise's own variables for a `run:` step still changes what mise reads there.

The golden image writes no system config, so this matters only for an image that adds one.

## Considered options

- **Honor the step's `MISE_CONFIG_FILE`.** A config from outside the repository would then reach the step's commands. ADR-0007 and ADR-0009 fail a step that sets a variable the isolation replaces, for the same reason.
- **Isolate later steps too, through `GITHUB_ENV`.** GitHub's runner has none of these variables. A second `jdx/mise-action` step in the job would find them in its environment and fail.

## Consequences

- A `jdx/mise-action` step that sets `MISE_CONFIG_FILE`, or that inherits it from the workflow, the job, or an earlier step's `GITHUB_ENV`, now fails. Before, it ran without that file.
- An image that adds a system config can change what the commands that still read it resolve. A tool that it pins is an image default, as ADR-0009 says.
