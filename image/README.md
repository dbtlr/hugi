# Golden image files

[Build, check, or replace the image](../docs/guides/image.md) on an Apple silicon Mac.
The build uses these files from the Hugi source archive.

```text
image/
|-- build.sh       Clone the pinned macOS 15 base and manage the build VM.
|-- provision.sh   Set up Homebrew, mise, fish, and the caches in the guest.
|-- tools.toml     Pin default versions for the guest.
`-- warm.tsv       List repositories, revisions, and install commands.
```

[build.sh](build.sh) pins `ghcr.io/cirruslabs/macos-sequoia-base` by digest.
[provision.sh](provision.sh) refreshes Homebrew and upgrades mise. It checks
for the flags that the [mise action](../docs/reference/mise-action.md) needs.
The image uses [tools.toml](tools.toml) as the global mise configuration.

## Add a tool

1. Add the tool and version to [tools.toml](tools.toml). Name the source of the pin in a comment.
2. To cache dependencies, add a tab-separated row to [warm.tsv](warm.tsv).
   Give the repository URL, revision, and install command. The build deletes
   the clone after the install and keeps the package caches.
3. [Replace the image](../docs/guides/image.md#replace-an-image).
4. [Check the tools in a clone](../docs/guides/image.md#check-the-tools-in-a-clone).

## Which tools do shells see?

The image puts mise shims first on `PATH` in `.zshenv`, `.zprofile`,
`.bash_profile`, and `.bashrc`. A plain Tart command and a non-interactive
Bash shell without login skip these files. Hugi computes a separate
[tool environment](../docs/reference/tools.md) for workflow steps.
