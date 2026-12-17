# The macOS timing experiment

Would a Mac finish the work before GitHub assigned a runner?
This experiment used an Apple M4 with 10 cores and 16 GB of memory.
The guests ran macOS 15. The scripts predate Hugi. To run a job today,
use the [first-run guide](../../docs/getting-started.md).

## What the measurements show

- [Hosted runs](github.tsv) include five attempts on one Loom commit.
  Three of ten macOS jobs received no runner. The longest waited 1,522 seconds
  before cancellation. For these rows the runner is blank and `run_s` holds the wait.
- All 34 [saved VM runs](vm-results.tsv) passed. In V6, the four-core VM
  ran Loom's Node job in 136 seconds. The clone took 0.1 seconds and boot
  took 16.7 seconds.
- [Direct host runs](results.tsv) sometimes finished faster but failed
  under load. The failures included a test that lost file system events.

The sample is small. The guest had local source clones, tools, and warm
caches. Hosted jobs included setup work. Times from this experiment
cannot predict how long a different lane will take.

## VM size and load

Eight cores saved little time compared with four. For the Loom Node job,
V6 took 136 seconds and C8 took 130.5 seconds. C2 took 200.1 seconds.
The recorded jobs with 4 GB of guest memory passed.

Boot time varied with load. The four-core V6 runs took 14 to 16.7 seconds
to boot. Across all configurations, the range was 13 to 48.6 seconds.
The slowest start was in V2 with two VMs. A second guest also slowed
individual jobs. The experiment found no startup advantage from resuming
a suspended guest.

From this directory, use these commands to inspect the unassigned jobs
and reproduce the saved VM count and boot range.

```sh
awk -F '\t' '$1 == "dbtlr/loomcli" && $5 == "" {print $2, $3, $7}' github.tsv
awk -F '\t' 'NR > 1 {
  if (NR == 2 || $5 < low) low = $5
  if ($5 > high) high = $5
  if ($7 == 0) passed++
} END {print passed, low, high}' vm-results.tsv
```

## What the scripts measured

The scripts expect Tart, a base VM named `ci-timing-base`, and local
source clones in `src/` beside the harness.

| File | Purpose |
| --- | --- |
| [harness.py](harness.py) | Read the pinned job and time each command. Replace checkout with a local clone. Skip setup, cache, and upload actions. |
| [vm-provision.sh](vm-provision.sh) | Install tools with mise, clone the projects, and warm caches. |
| [vm-run.sh](vm-run.sh) | Clone, boot, time a lane, and delete the guest. `VM_CPU` and `VM_MEM` control its size. |
| [vm-capacity.sh](vm-capacity.sh) | Compare resume with cold boot and check the two-guest limit. |
| [gh-reruns.sh](gh-reruns.sh) | Rerun a completed GitHub Actions run and record queue and execution times. |
