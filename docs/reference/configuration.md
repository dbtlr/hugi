# Host configuration

The host controls access and resources. The repository's [lane declaration](lanes.md)
selects jobs. Unknown keys, including `lanes` and the old `path` setting,
make the host configuration invalid.

## File selection

Hugi uses the first applicable path.

1. The `--config` option for commands that accept it.
2. The `HUGI_CONFIG` environment variable.
3. `$XDG_CONFIG_HOME/hugi/config.yaml`, normally `~/.config/hugi/config.yaml`.

The [installed service](../guides/service.md) uses the default paths.
The configuration check prints effective values. A missing or invalid file
gives exit code 1 and identifies the problem, such as `repositories[2]`.

```sh
hugi config check --config ~/.config/hugi/config.yaml --format json
```

## Example with all settings

```yaml
repositories:
  - dbtlr/hugi
allowlist:
  - dbtlr
poll_interval: 60
vm:
  cpus: 4
  memory_gb: 4
quiet_host:
  load_limit: 16
  max_wait: 1800
runs:
  max_age_days: 30
  max_size_gb: 5
github_app:
  app_id: 123456
  private_key_path: ~/.config/hugi/app.pem
web:
  port: 8470
  url: https://hugi.example.ts.net
```

## Keys and limits

| Key | Default or requirement | Accepted values |
| --- | --- | --- |
| `repositories` | Required | One or more `owner/name` entries. Names ignore case. |
| `allowlist` | Required | A list of GitHub logins. An empty list excludes all pull requests. |
| `poll_interval` | 60 seconds | 15 to 3,600 seconds between poll starts. |
| `vm.cpus` | 4 | 1 to 16. The host must support the selected size. |
| `vm.memory_gb` | 4 | 2 to 64 GB. |
| `quiet_host.load_limit` | Twice the host's CPU count | 1 to 1,000. A one-minute load average above it [holds lanes](coordinator.md#quiet-host-waits). |
| `quiet_host.max_wait` | 1,800 seconds | 0 to 86,400 seconds. The cap on that wait; 0 holds no lane. |
| `runs.max_age_days` | 30 | 1 to 3,650 days. |
| `runs.max_size_gb` | 5 | 1 to 100,000 GB. |
| `github_app.app_id` | Required with `github_app` | Numeric GitHub App ID. |
| `github_app.private_key_path` | Required with `github_app` | Absolute path or a path starting with `~/`. |
| `web.port` | Required with `web` | Local port, 1024 to 65535. |
| `web.url` | Required with `web` | HTTP or HTTPS origin for the [run page](run-page.md). |

Only the coordinator uses `vm` and `quiet_host`. The coordinator and
[`hugi pair`](pairing.md) use `web`. Manual runs use the default VM size.
The coordinator and comparison command need [App credentials](../guides/coordinator.md#give-the-github-app-access).
A manual run needs neither. The `runs` limits control [retention](records.md#retention).

## Web origin

Every configuration reader validates `web`. The origin includes a scheme,
host, and optional port. Hugi drops a single trailing slash. Paths, credentials,
queries, and fragments are invalid.

The spelling must match a browser's origin. Use lowercase ASCII host names
with `xn--` for international names, four decimal parts for IPv4, or the shortest
form for IPv6. Omit port zero and the default ports (443 for HTTPS, 80 for HTTP).
On a noncanonical origin, Hugi reports the expected spelling.
Restart the service after a change.
