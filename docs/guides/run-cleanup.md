# Check for a leftover VM

A failed deletion leaves the verdict intact. Hugi reports the VM name in
the warning and the [run record](../reference/records.md).

## Identify the VM

```sh
tart list
```

Manual runs use `hugi-run-`. The coordinator uses `hugi-svc-` and retries
cleanup on [startup](../reference/coordinator.md#startup). If the service is
running, [check its status](service.md) before you do anything else.

## Remove the leftover clone

Only delete a clone that matches the warning and belongs to a finished run.
Replace the example name with that exact name. Never delete the golden image.

```sh
tart delete hugi-run-1234abcd
```

If deletion stopped midway, the directory can remain in Tart's VM store
even when the list omits it. Tart can still remove the named VM if its
`config.json` exists. Without that file, Tart refuses the directory.
Inspect the exact directory in the [VM store](service.md#check-paths-after-a-reboot)
before any manual removal.
