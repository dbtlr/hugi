# Hugi documentation

[Run your first lane](getting-started.md) to try Hugi on an Apple silicon Mac.
For the design behind a run, see [How Hugi works](how-it-works.md).

## Choose a task

| I want to… | Start here | Details |
| --- | --- | --- |
| Try an existing job | [Run a lane](reference/run.md) | [Source snapshots and cache](reference/source.md) |
| Check a workflow | [Supported actions](supported-actions.md) | [Workflow syntax](reference/workflows.md) · [Tool versions](reference/tools.md) · [mise action](reference/mise-action.md) |
| Maintain a Mac | [Build the golden image](guides/image.md) | [Image files](../image/README.md) · [Install or update Hugi](guides/install.md) · [Check for a leftover VM](guides/run-cleanup.md) |
| Automate pull requests | [Set up the coordinator](guides/coordinator.md) | [Lane declaration](reference/lanes.md) · [Host configuration](reference/configuration.md) |
| Investigate a run | [Find the logs](guides/logs.md) | [Run records](reference/records.md) · [Run page](reference/run-page.md) · [Why a run failed](reference/failures.md) · [Problems](reference/problems.md) · [GitHub statuses](reference/statuses.md) |
| Open the dashboard in a browser | [Pair a browser](guides/pair.md) | [Dashboard](reference/dashboard.md) · [Cancel and run again](reference/controls.md) · [Browser pairing](reference/pairing.md) · [Run page](reference/run-page.md) |
| Diagnose a delay | [Check the service](guides/service.md) | [Polling and retries](reference/coordinator.md) |
| Compare Hugi with GitHub | [Read a comparison](guides/compare.md) | [Pairing and classification](reference/compare.md) |
| Require a lane | [Promote a repository](guides/promotion.md) | [Rehearse or use the fallback](guides/fallback.md) |

## Work on Hugi

- [Build and test Hugi](contributing.md)
- [Write documentation](writing.md)
- [Look up a term](glossary.md)
- [Read the architecture decisions](decisions/README.md)
- [Inspect the original timings](../spike/ci-timing/README.md)

[Project overview](../README.md)
