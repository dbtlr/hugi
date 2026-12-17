# ![Hugi](docs/assets/hugi-banner.svg)

Hugi runs macOS checks on your own Mac and posts the results to GitHub.

Loom ran CI [five times on the same commit](spike/ci-timing/README.md).
Three of the ten macOS jobs never got a runner. One waited 25 minutes for a Mac
before it was canceled. It never ran a single test.

Hugi schedules the work itself. It reads the jobs you choose from your GitHub
Actions workflow. Each job runs in a fresh macOS virtual machine (VM).
You can test a commit locally or let Hugi check pull requests as they arrive.

## Is Hugi a good fit?

- You have an Apple silicon Mac and a macOS job that can run without secrets.
- Your job uses [supported actions](docs/supported-actions.md) and can run on
  macOS 15. Hugi uses the same OS image for every supported macOS label.
- You want to keep your existing workflow. A **lane** is one job with its
  matrix values fixed. You can run the macOS lane on your Mac and leave Linux
  on GitHub.

Use Hugi for verification. Keep signing, publishing, and release jobs on GitHub.

## Run your first lane

[Install Hugi and build the VM image](docs/getting-started.md) with Tart.
The guide includes a small project you can try without a GitHub App.

If you already have the image, go to a local Git repository. For a job named
`test` in `.github/workflows/ci.yml` on the `main` branch, run the following command.

```sh
hugi run ./ main ci.yml:test
```

Hugi tests the committed files. It prints a **verdict** and the path to the logs.
A successful run includes this line.

```text
verdict: pass (passed)
```

## Check pull requests

[Set up the coordinator](docs/guides/coordinator.md) to watch GitHub.
Hugi tests the merge commit and posts a status on the pull request's head commit.

```mermaid
flowchart TD
    A[Hugi selects a lane] --> B[VM tests the merge commit]
    B --> C[Hugi posts the verdict on the head]
```

Start with Hugi and GitHub running the same jobs. [Compare their results](docs/guides/compare.md)
before you [require Hugi to pass](docs/guides/promotion.md).
Loom uses this approach for its Node and Bun checks on macOS.

## Explore Hugi

- [Documentation](docs/README.md) covers setup, workflow support, and operations.
- [How Hugi works](docs/how-it-works.md) explains scheduling and isolation.
- [Contribute to Hugi](docs/contributing.md) explains how to build, test, and write documentation.
- [MIT license](LICENSE)
