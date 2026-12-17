# Run your first lane

Run a small job on your Mac. This example uses a local Git repository.
You need no GitHub account, App, or service configuration.

## Prepare the Mac

Use an Apple silicon Mac with Git, [Tart](https://tart.run), and network access.
The first image build downloads about 33 GB and usually takes 15 to 30 minutes.
The build stops if a VM is running.

1. [Install Hugi](guides/install.md). Check that the shell finds each program.

   ```sh
   hugi --version
   git --version
   tart --version
   ```

2. [Build the golden image](guides/image.md#build-the-image) from the matching Hugi source archive.
   Check that the list includes `hugi-golden`.

   ```sh
   tart list
   ```

## Create a small project

Use a new directory outside the Hugi source tree. Git needs a name and email
for the local commit. Stop if `hugi-example` already exists.

```sh
mkdir hugi-example && cd hugi-example
git init -b main
mkdir -p .github/workflows
```

Save this workflow as `.github/workflows/ci.yml`. The job checks that the guest
runs macOS. It needs no setup action or checkout.

```yaml
name: Check the guest
on: push
jobs:
  test:
    runs-on: macos-latest
    steps:
      - name: Check the operating system
        run: test "$(uname -s)" = Darwin
```

Commit the workflow. Hugi reads files at the commit, so it cannot see unsaved or uncommitted changes.

```sh
git add .github/workflows/ci.yml
git commit -m "Check the guest operating system"
```

## Run the job

From `hugi-example`, select the local repository, branch, workflow file, and job ID.

```sh
hugi run ./ main ci.yml:test
```

Hugi clones the golden image, runs the step, and deletes the clone.
Look for this line near the end of the report.

```text
verdict: pass (passed)
```

If the step fails, open the [step log](guides/logs.md).
If Hugi cannot give a verdict, check the [exit code](reference/run.md#exit-codes).

## Try your own workflow

Choose a committed job that uses [supported actions](supported-actions.md).
If the job has a matrix, [select one row](reference/run.md#select-a-matrix-row).
To run jobs on new pull requests, [set up the coordinator](guides/coordinator.md).
