# Restore hosted checks during an outage

[Check the service](service.md#distinguish-a-delay-from-an-outage) first.
If recovery will take longer than merges can wait, restore the hosted jobs.
Keep macOS verification required throughout.

```mermaid
flowchart TD
    A[Hugi checks required] --> B[Require hosted checks instead]
    B --> C[Merge the restored GitHub workflow]
    C --> D[Refresh open pull requests]
    D --> E[Compare again before promotion]
```

## Swap the required checks

Change the settings first. The pull request that restores the jobs can
then merge when its hosted jobs pass.

1. [Read the current settings](promotion.md#prepare-the-settings-change) to set `endpoint` and save `required-checks-now.json`.
   Keep the original backup. The same classic branch protection and admin requirements apply.
2. Replace the four example names below. Use the exact names of the promoted lanes and their hosted jobs.
   Check that the existing statuses belong to the expected Apps.

   ```sh
   jq '{strict, checks: (
     [.checks[] | select(.context | IN("hugi / node_macos", "hugi / bun_macos",
       "node / macos-latest", "bun / macos-latest") | not)] + [
       {context: "node / macos-latest", app_id: 15368},
       {context: "bun / macos-latest", app_id: 15368}])}' required-checks-now.json > fallback.json &&
     cat fallback.json
   ```

3. **This update replaces every required check.** Verify the branch, strict setting, and unrelated checks.
   If someone changed the list, start again with a fresh copy.
4. Apply the change. Verify that GitHub Actions now owns the required macOS checks.

   ```sh
   gh api -X PATCH "$endpoint" --input fallback.json &&
     gh api "$endpoint" --jq '.checks[] | "\(.context) \(.app_id)"'
   ```

For a rehearsal, skip the workflow change.

## Restore the workflow

1. In one pull request, move the jobs back to the GitHub workflow.
   Restore the `needs` entries and expressions that used those jobs.
   Point `.github/hugi.yaml` back to the GitHub workflow.
2. Check that GitHub runs the restored jobs on this pull request. Merge after they pass.
3. Update each other open pull request. A push, a branch update, or a close
   and reopen can trigger the restored jobs. A commit on the default branch alone does not.

When Hugi recovers, [promote the repository again](promotion.md#before-you-promote).
That process removes the hosted requirements before their jobs disappear.

## Rehearse in shadow

This rehearsal changes real branch protection. Schedule it with the repository
administrators. Use a fresh directory for each rehearsal so the backup
matches the current settings. Preserve any older baseline separately.
Avoid concurrent edits.

1. Open a test pull request from an admitted author. Leave it unmerged.
   Choose a change that triggers every lane.
2. [Save the settings](promotion.md#prepare-the-settings-change) and
   [require Hugi](promotion.md#require-the-hugi-statuses). Keep both workflows in place.
   Check that GitHub requires each Hugi status before merge.
3. [Swap the checks](#swap-the-required-checks). Push a new commit to the test
   branch so the old head's checks cannot satisfy the requirement.
   Confirm that the hosted jobs now block the merge until they pass.
4. Check that no unrelated setting changed. Restore the saved list from this rehearsal.
   Verify that the comparison prints `restored`.

   ```sh
   jq '{strict, checks}' required-checks-before.json > restore.json &&
     gh api -X PATCH "$endpoint" --input restore.json &&
     gh api "$endpoint" > restored.json &&
     jq -S '{strict, checks}' restored.json > actual.json &&
     jq -S . restore.json > expected.json &&
     diff expected.json actual.json && echo restored
   ```

5. Close the test pull request without merging it.

At each stage, replace `42` with the test pull request number to check the merge state.

```sh
gh pr view 42 -R "$repo" --json mergeStateStatus
```

Expect `BLOCKED` while checks are missing or running. With all other requirements
met, expect `CLEAN` after they pass. A branch that must catch up can show `BEHIND`.
The rehearsal tests both settings changes. Only a real fallback tests the
reverse workflow change.
