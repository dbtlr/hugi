# Promote a repository

Promotion makes Hugi's statuses required checks. It also moves the macOS
jobs out of GitHub Actions. After that, merges depend on Hugi and the
promoted jobs have no hosted results to compare.

These commands apply to **classic branch protection** with required checks
already enabled. Rulesets use a different API. You need repository admin
access, GitHub CLI, and jq.

## Before you promote

- Explain each disagreement in the [comparison report](compare.md). No fixed number of matches decides promotion.
- Set an alert for a stopped agent or stalled polls. Allow time for the longest lane to finish between polls.
- [Rehearse the fallback](fallback.md#rehearse-in-shadow) while GitHub still runs the jobs.
- Check that every required lane runs on every pull request. Remove pull request path filters in the Hugi workflow. Check the job's `if` condition too.
- Split out jobs for tags, schedules, or manual runs. Keep them in GitHub Actions.
- Check the author allowlist. A pull request from an excluded author never gets the status. Bot logins such as `dependabot[bot]` cannot join the list. Arrange another route, such as a new pull request from an admitted author.

## Prepare the settings change

The example uses Loom's two lanes. Replace the repository, default branch,
numeric App ID, and both pairs of names with your own values. Check the
[Hugi status names](../reference/statuses.md) and [hosted names](../reference/compare.md#pairing-with-hosted-jobs).
Work in a new private directory for each rehearsal. The Hugi App ID comes from `github_app.app_id`. GitHub Actions uses `15368`.

```sh
repo=example/project
branch=main
app=123456
endpoint="repos/$repo/branches/$branch/protection/required_status_checks"
gh api "$endpoint" > required-checks-now.json &&
  jq '{strict, checks}' required-checks-now.json
```

Before the first change, save the original settings. Skip this copy if the
directory already contains your backup. Keep the original file after promotion.

```sh
cp -n required-checks-now.json required-checks-before.json
```

## Require the Hugi statuses

**The update replaces the entire list.** Coordinate with other administrators.
Read the settings again if they change. Stop if the list is missing, the
names belong to another App, or the proposed update changes unrelated checks.

1. Prepare the replacement. Keep the strict setting. Remove the corresponding hosted checks, including any added during a fallback.

   ```sh
   jq --argjson app "$app" '{strict, checks: (
     [.checks[] | select(.context | IN("node / macos-latest", "bun / macos-latest",
       "hugi / node_macos", "hugi / bun_macos") | not)] + [
       {context: "hugi / node_macos", app_id: $app},
       {context: "hugi / bun_macos", app_id: $app}])}' required-checks-now.json > promote.json &&
     cat promote.json
   ```

2. Check the target branch, names, and App IDs. Pinning each check to its App prevents another writer from satisfying the requirement.
3. Apply the reviewed list. Read it back to verify the change.

   ```sh
   gh api -X PATCH "$endpoint" --input promote.json &&
     gh api "$endpoint" --jq '.checks[] | "\(.context) \(.app_id)"'
   ```

If this is a [rehearsal](fallback.md#rehearse-in-shadow), return to it now.
During shadow, Hugi already posts the statuses. A pull request outside a
path filter may have to wait until the promotion merges.

## Move the jobs

Require the statuses **before** merging the workflow change.
Make these changes together in one pull request, as [ADR-0004](../decisions/0004-lanes-declared-in-hugi-yaml.md#promotion) specifies.

1. Move each selected job to a complete workflow directly under `.github/hugi/`.
   Keep the job IDs, expanded rows, matrix key order, environment, defaults, and applicable triggers.
2. Remove those macOS jobs or matrix rows from GitHub's workflow. Check `include` entries too.
3. Remove references to moved jobs in `needs`. Rewrite expressions that read their results or outputs.
4. Point [the lane declaration](../reference/lanes.md) at the new file.

For example, a repository with a separate macOS workflow can have this layout.

```text
.github/
|-- hugi.yaml          Selects jobs from .github/hugi/mac.yml.
|-- hugi/
|   `-- mac.yml        Hugi runs the promoted macOS jobs.
`-- workflows/
    `-- ci.yml         GitHub runs the remaining jobs.
```

The promotion pull request uses its own workflows. Check that the required
Hugi statuses pass and GitHub no longer runs those jobs. Then merge.
If a status stalls, [check the service](service.md#distinguish-a-delay-from-an-outage).
