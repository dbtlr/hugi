# Golden image

`build.sh` builds the tart VM image that every Hugi lane runs in. Each run clones the image, runs one lane, and deletes the clone.

## Usage

```sh
image/build.sh [--replace] [name]
```

- `name` defaults to `hugi-golden` and must start with `hugi-`, so the script can never touch another VM.
- If `name` exists, the script stops unless you pass `--replace`. The new image is built under a temporary name and replaces the old one only after the build succeeds. A failed build leaves the old image in place.
- The host needs only [tart](https://tart.run) and network access. Nothing is read from other VMs or from local source clones.
- The build refuses to start while any VM is running, because macOS allows two macOS guests at once.
- The build VM has 4 CPUs and 4 GB of memory, the size runs use. The temporary VM is stopped and deleted on every exit path.

The first build downloads the base image (about 33 GB) and takes roughly 15 to 30 minutes. A later build starts from the cached base.

## What the image holds

| Part | Source |
| --- | --- |
| macOS 15 base | `ghcr.io/cirruslabs/macos-sequoia-base`, pinned by digest in `build.sh` |
| mise, fish | Homebrew, in the base image or installed during the build. The build refreshes Homebrew's formula index and upgrades mise to its newest release, and fails when mise lacks a flag that a `jdx/mise-action` step needs ([ADR-0007](../docs/decisions/0007-a-workflow-installs-tools-from-its-mise-config.md)). |
| Node, pnpm, Bun, Rust (with clippy and rustfmt), PowerShell | [`tools.toml`](tools.toml), installed by mise as the global config |
| Warm package caches | [`warm.tsv`](warm.tsv): one install per enrolled lane, then the clone is deleted |

The mise shims directory comes first on `PATH` in `.zshenv`, `.zprofile`, `.bash_profile` and `.bashrc`, so zsh and login or interactive bash find the pinned tools ahead of the base image's Homebrew copies. A plain `tart exec` command or a non-interactive, non-login bash (`bash -c`) reads none of these files. Hugi's VM runner does not use the shims either: it computes a tool environment with `mise env` after installing the lane's tools and sets `PATH` and the tool variables for every step ([ADR-0006](../docs/decisions/0006-a-lane-chooses-where-its-tools-come-from.md)). The exception is a job with a `jdx/mise-action` step: when its `add_shims_to_path` is true, the default, the later steps get the shims directory on `PATH`, behind the workflow tools' bin directories ([ADR-0007](../docs/decisions/0007-a-workflow-installs-tools-from-its-mise-config.md)). The image holds no secrets.

### Enrolled lanes

| Repository | Lane | Tools |
| --- | --- | --- |
| `dbtlr/norn-next` | determinism and filesystem (macOS ARM64) | Rust from `rust-toolchain.toml` |
| `dbtlr/loomcli` | `node_macos`, `bun_macos` | Node, pnpm, Bun, fish, PowerShell |
| `dbtlr/mimir` | `build mimir-darwin-arm64` | Bun |

## Add a toolchain

1. Add the tool and version to `tools.toml`, with a comment naming where the pin comes from.
2. If the lane has dependencies worth caching, add a line to `warm.tsv`: repository URL, revision, install command, separated by tabs.
3. Run `image/build.sh --replace`.

## Check an image

```sh
vm="hugi-check-$$"
if tart clone hugi-golden "$vm"; then
  tart run "$vm" --no-graphics &
  # Wait up to five minutes for the guest agent before checking the tools.
  for _ in $(seq 60); do tart exec "$vm" true 2>/dev/null && break; sleep 5; done
  tart exec "$vm" zsh -lc 'cargo --version && node --version && bun --version && pnpm --version'
  tart stop "$vm"; tart delete "$vm"
fi
```

A fresh name per check means a VM left by an earlier check is never reused or deleted by mistake.

## When Install tools fails to verify a tool

mise checks a tool's GitHub artifact attestations before it installs the tool. To check one, it loads the sigstore trust root from `tuf-repo-cdn.sigstore.dev`. The image keeps a cached copy from its build, so a run reaches that server only after the cached copy goes stale, about a week after a build. When a lane's Install tools step fails with `GitHub artifact attestations verification failed` and the same error carries a `TUF error` about fetching from that server, the image's mise most likely can no longer talk to it. Rebuild the image with `image/build.sh --replace`: the build upgrades mise to its newest release. An attestation failure without the TUF error, such as a GitHub API error or rate limit, has another cause, and a rebuild does not fix it. Reproduce the failure, and test a fix, in a clone of the image rather than on the host: a mise that fails in the guest can pass on the host, as the old one below did.

For example, in December 2026 the server stopped accepting TLS 1.2. The image's mise 2026.11.14 could not connect from macOS 15 (`client error (Connect): bad protocol version`), and every lane that installs pnpm failed until a rebuild brought in mise 2026.12.4. A line in the same error about a signer workflow mismatch, where the certificate identity is `https://dotcom.releases.github.com`, refers to GitHub's own release attestation. mise skips that attestation, and it is not the cause.
