# Build and check the golden image

Each run starts with a clone of `hugi-golden`. The image contains macOS 15,
tools, and package caches. It contains no secrets.

## Build the image

Use an Apple silicon Mac with [Tart](https://tart.run) and network access.
Allow about 33 GB for the first base image download and 15 to 30 minutes
for the first build. Later builds can reuse the base image.

1. Check your [installed version](install.md).

   ```sh
   hugi --version
   ```

2. Download the matching **Source code** archive from [Hugi releases](https://github.com/dbtlr/hugi/releases).
   Extract it. Open a terminal in the extracted folder that contains `image/`.
3. Check that no VM is running. The script refuses to build on a busy host.
   macOS permits two macOS guests at once. The build uses four CPUs and 4 GB of memory.

   ```sh
   tart list
   ```

4. Build the image. The script stops if `hugi-golden` already exists.

   ```sh
   image/build.sh
   ```

5. Check that the list now includes `hugi-golden`.

   ```sh
   tart list
   ```

You can now [run your first lane](../getting-started.md#create-a-small-project).

## Replace an image

If you need another image, pass a name that starts with `hugi-`.
Use only letters, digits, periods, underscores, and hyphens after the prefix.
Use the default name for normal runs.

To refresh the default image, wait until the Mac is idle. Run this command
from the source root. It replaces the old image after a successful build.

```sh
image/build.sh --replace
```

The script builds under a temporary name. It cleans up the temporary VM on exit.
If the final rename fails, check the message and the VM list before you retry.

## Check the tools in a clone

Run this check on an idle Mac. It uses a fresh name and only stops and
deletes the clone it created. Allow up to five minutes for the guest agent.

```sh
vm="hugi-check-$$"
if tart clone hugi-golden "$vm"; then
  tart run "$vm" --no-graphics &
  for attempt in $(seq 60); do
    tart exec "$vm" true 2>/dev/null && break
    sleep 5
  done
  tart exec "$vm" zsh -lc 'cargo --version && node --version && bun --version && pnpm --version'
  tart stop "$vm"
  tart delete "$vm"
fi
```

Expect four version strings. See the [image files](../../image/README.md)
for the pins and steps to add a tool.

## Diagnose a tool verification failure

Check the **Install tools** log. Look for both `GitHub artifact attestations verification failed`
and a `TUF error` when mise contacts `tuf-repo-cdn.sigstore.dev`.
The guest may have an old version of mise. It refreshes the cached Sigstore
trust root after about a week, so the problem can appear days after a build.

Reproduce the failure in a clone. Test the fix there too. A successful host
install tells you little about the guest. [Rebuild the image](#replace-an-image)
to update mise. If the log shows a GitHub API error or rate limit without the
TUF error, investigate that error first.

For example, when the server stopped accepting TLS 1.2, mise 2026.11.14 on
macOS 15 reported `client error (Connect): bad protocol version`. Rebuilding
with mise 2026.12.4 fixed pnpm installs. The same log mentioned a signer
mismatch for `https://dotcom.releases.github.com`. That was GitHub's own
release attestation, which mise skips.
