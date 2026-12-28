# Contribute to Hugi

Hugi is a TypeScript CLI built with [Loom](https://www.npmjs.com/package/@loomcli/loom)
and [Bun](https://bun.sh). Read the [glossary](glossary.md) and the
[decisions](decisions/README.md) that apply to your change.

## Build and test

From the repository root, install the version in [mise.toml](../mise.toml).
Use a shell with [mise](https://mise.jdx.dev/) active.

```sh
mise install
bun install --frozen-lockfile
bun run check
bun run test
bun run build
./dist/hugi --version
```

The check covers formatting, lint, and types. The binary should print the
version in [package.json](../package.json). The default tests skip real VMs.
Keep the test temporary directory outside any Git checkout. One source test
uses a directory that must have no parent repository.
On an idle Mac with Tart, run the VM tests separately.
The second command also needs the [golden image](guides/image.md).

```sh
bun run test:vm
bun run test:vm:golden
```

After a change to the [live output](reference/run-page.md#live-output), run them with
`HUGI_VM_WATCH=1` too. Someone then watches every run, and no result may change.

CI has no Git identity. If a test commits a fixture, set the author and
committer explicitly. See [the host source tests](../src/source/host-source.test.ts).
To test without your global Git settings, run the following command.

```sh
GIT_CONFIG_GLOBAL=/dev/null bun test src/source/host-source.test.ts
```

## Add an action

1. Write a failing test for the mapping. Cover unsupported inputs and unpinned versions.
2. Add the mapping and its input list in [the resolver](../src/toolchain/).
   Return pinned mise specs or give a reason for a no-op. Reject behavior the guest cannot reproduce.
3. Read repository files through `readRepoFile` at the lane's commit. Keep the steps in the workflow.
4. Update [supported actions](supported-actions.md) and the fixture evidence. Run the checks above.

Tests read [workflow fixtures](../src/lane/fixtures/) with `readLane`.
The extra [toolchain fixtures](../src/toolchain/fixtures/) are verbatim copies.

| Repository | Commit | File |
| --- | --- | --- |
| `dbtlr/norn` | `7e71dfe81` | `rust-toolchain.toml` |
| `dbtlr/mimir` | `810a1fb3f` | `.tool-versions` |

Both Loom fixtures specify pnpm's version in the workflow. They omit the package manifests.

## Update the documentation

Follow [the writing standard](writing.md). Check the paths in CLI help
and the install version in [the release guide](guides/install.md).

## Maintain the release files

A `v<version>` tag triggers the [release workflow](../.github/workflows/release.yml).
It builds the Apple silicon binary on Linux, writes `SHA256SUMS`, and publishes both.
The version must match [package.json](../package.json).

Loom generates [the installer](../install.sh). To regenerate it, use Loom's template.

```sh
bun x loom init --only install
```

## Update the Loom skills

Loom also generates the agent skills in [.agents/skills](../.agents/skills/). The entries in
`.claude/skills` link to them. After you upgrade `@loomcli/loom`, refresh the skills.

```sh
bun x loom init --only skill
```
