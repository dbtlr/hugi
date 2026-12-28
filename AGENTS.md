# Work on Hugi

## Documentation

Before you write or review a README, a guide, a reference, or CLI help, follow
[Write documentation](docs/writing.md). Start at the [documentation index](docs/README.md)
to find the page that owns the behavior. Update that page and check the links and examples in the same change.

## Loom

Hugi is built with Loom. Before you change or test a command, a plugin setting, the build, or
the release, load the `loom-typescript` skill in `.agents/skills/`. Hugi differs from its conventions in two ways:

- `createApp` in `src/app.ts` builds the Application. The skill calls that module `src/application.ts`.
- GitHub generates the release notes from pull requests. A change needs no changelog fragment, so the
  `loom-changelog` skill does not apply.

`loom init` manages both skills. [Refresh them](docs/contributing.md#update-the-loom-skills) instead of editing them.
