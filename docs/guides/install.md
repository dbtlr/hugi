# Install or update Hugi

Hugi publishes a binary for Apple silicon Macs. Each [release](https://github.com/dbtlr/hugi/releases)
includes `hugi-darwin-arm64` and its checksum in `SHA256SUMS`.

## Install a release

This example installs version 0.10.0 in `~/.local/bin`. It downloads the installer
first so that a failed download stops the command. The installer checks the
binary against the checksum and moves it into place in one rename.

```sh
script=$(curl -fsSL https://raw.githubusercontent.com/dbtlr/hugi/v0.10.0/install.sh) &&
  printf '%s\n' "$script" | sh -s -- 0.10.0
```

If your shell does not search the install directory, add it to the current session.

```sh
export PATH="$HOME/.local/bin:$PATH"
hugi --version
```

Expect `0.10.0`. To use this path in new sessions, add the export to your shell profile.
Next, [build the golden image](image.md). The binary does not include the image scripts.

## Try a separate copy

From the extracted source archive, use the [installer](../../install.sh) with an absolute directory.
Omit the version to get the latest release.

```sh
sh install.sh --help
sh install.sh --unmanaged --dir "$PWD/try" 0.10.0
./try/hugi --version
```

## Update or return to an earlier version

Hugi has no self-update command. Install the version you need.
The installer leaves a running service alone. On its next start, launchd uses
the new binary with the old service settings.

If you run the service, wait until the run is idle. Then [install the service again](coordinator.md#start-the-service)
to update the settings and restart the agent. A restart interrupts an active run.
Hugi can run that lane again after the restart.
