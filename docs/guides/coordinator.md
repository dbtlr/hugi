# Set up the coordinator

Use the coordinator to check new commits automatically. Start in shadow.
Keep the hosted macOS job running while you compare results.

First, [run one lane locally](../getting-started.md). Use a public repository
that the guest can fetch without credentials. These examples use the `test`
job in `ci.yml`. To check pull requests, its workflow must include
`pull_request` as well as `push`.

## Select a job in the repository

Add `.github/hugi.yaml` to the repository that contains the workflow.
Use the job ID under `jobs`. This example assumes a single macOS job without a matrix.

```yaml
lanes:
  - workflow: ci.yml
    jobs: [test]
```

Commit the file. Keep the steps in `.github/workflows/ci.yml`.
For a matrix job, [select the macOS rows](../reference/lanes.md).

## Give the GitHub App access

Create a [GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)
without a webhook. Grant these repository permissions.

| Permission | Access | Purpose |
| --- | --- | --- |
| Commit statuses | Read and write | Find existing verdicts and post new statuses. |
| Contents | Read | Read declarations, workflows, and commits. |
| Pull requests | Read | List open pull requests and check the merge state. |
| Actions | Read | Read hosted jobs and logs for comparisons. Only the comparison command needs this. |
| Metadata | Read | GitHub grants this automatically. |

Install the App on the repository. Save the App ID. On the Mac, create the
configuration directory.

```sh
mkdir -p ~/.config/hugi
```

Generate a private key.
Store the key on the host at `~/.config/hugi/app.pem`. Never put it in a
repository or VM. The key must be a regular file you own, with no access
control list or permissions for other users.

On macOS, restrict the key after you save it.

```sh
chmod -N ~/.config/hugi/app.pem
chmod 600 ~/.config/hugi/app.pem
```

## Configure the host

Save the following YAML in `~/.config/hugi/config.yaml`. Replace the repository,
login, and numeric App ID. The allowlist applies to all enrolled repositories.
Default branch commits run regardless of author.

```yaml
repositories: [example/project]
allowlist: [alice]
github_app:
  app_id: 123456
  private_key_path: ~/.config/hugi/app.pem
```

Check the [configuration](../reference/configuration.md). Expect the effective
settings with defaults. This check does not test App access.

```sh
hugi config check
```

## Start the service

Run the installed binary from a shell that can find Tart and Git.
If you are logged in to the Mac's desktop, the launchd user agent starts
immediately. Otherwise it starts at your next login. It can then post real statuses.
[Startup cleanup](../reference/coordinator.md#startup) removes VMs named `hugi-svc-*`.
Reserve that prefix for Hugi.

```sh
hugi service install
hugi service status
```

The install command waits three seconds and reads the agent twice. It prints
`Installed com.dbtlr.hugi and started it` with the process ID when the agent
stays up. If the agent exits or restarts in that time, the command fails and
leaves the unit installed. Read the startup error with `hugi logs --service`.

Look for a running agent and a successful poll. Open a pull request as an
admitted author. Check for `hugi / test` on the head commit. If it never
appears, [check the service](service.md) and the [event filters](../reference/lanes.md#event-selection).

To run in the foreground instead, stop the agent first. Press Ctrl-C to stop the foreground coordinator.

```sh
hugi serve --config ~/.config/hugi/config.yaml
```

Next, [compare the verdicts](compare.md).
