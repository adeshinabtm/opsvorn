# Private locations and runners

A runner is a small program that checks things from where you put it: another region, or a network that Opsvorn can't reach. It connects out to Opsvorn over HTTPS and asks for work, so you don't open any port towards it.

- [Add a location](#add-a-location)
- [Use it](#use-it)
- [What else a runner can do](#what-else-a-runner-can-do)
- [Settings](#settings)
- [When something is wrong](#when-something-is-wrong)

## Add a location

1. Open **Locations → Add a private location** and name it after the place, for example `eu-west` or `office`.
2. Copy the token. It starts with `vgr_` and is shown once. If you lose it, choose **Rotate token** in the location's menu.
3. Choose where the runner will run and follow the commands on the page: **Docker**, **Kubernetes**, **Linux (systemd)**, **Node.js** or **CI pipeline**. They fetch the runner from your own Opsvorn, so the machine needs nothing from this repository.
4. The location turns online within a few seconds. Choose **Alert when a runner stops** there, so that a dead runner doesn't go unnoticed.

With Node.js 20.19 or later, for example:

```bash
mkdir -p opsvorn-runner && cd opsvorn-runner
curl -fsSL https://opsvorn.example.com/install/opsvorn-runner.tgz | tar -xz
node opsvorn-runner.mjs install-browser   # only for browser tests and bots
OPSVORN_URL=https://opsvorn.example.com OPSVORN_RUNNER_TOKEN=vgr_… node opsvorn-runner.mjs
```

Start a second runner with the same token to share the work and to keep going when one machine stops.

## Use it

Add the location to a monitor. A monitor can run from several, and **Down when failing in** (`minFailingLocations` in the API) sets how many have to see a problem before anyone is paged. Two or more keeps one bad network link from waking you up.

## What else a runner can do

- **Read systems only its network can reach.** Databases, data warehouses, SNMP devices, network discovery, path tests and certificates have a **Connect from** choice (`locationId` in the API).
- **Run heavier work:** [load tests](load-testing.md), [bots](rpa.md) and [synthetic test suites](synthetics.md).
- **Report its machine.** CPU, memory, disk and network appear under [Infrastructure](telemetry/infrastructure.md).

## Settings

| Variable | Default | What it does |
|---|---|---|
| `OPSVORN_URL` | | Address of your Opsvorn |
| `OPSVORN_RUNNER_TOKEN` | | The location's token |
| `OPSVORN_RUNNER_CONCURRENCY` | 10 | Checks run at the same time |
| `OPSVORN_RUNNER_TASK_CONCURRENCY` | 2 | Load tests, bots and test suites run at the same time. 0 turns them off. |
| `OPSVORN_BROWSER_PATH` | found automatically | Chrome, Edge or Chromium for browser tests |
| `OPSVORN_RUNNER_HOST_METRICS` | `true` | `false` stops reporting the machine |
| `OPSVORN_HOSTNAME`, `OPSVORN_HOST_TAGS` | the machine's name | Name and tags of the machine in Opsvorn |

In a checkout of this repository, `pnpm runner` starts the same program and reads `.env`. `docker compose --profile runner up -d` starts one next to a local server.

## When something is wrong

- **The location stays offline.** The runner prints why it can't connect. It needs to reach your Opsvorn address over HTTPS and to trust its certificate. For a private certificate authority, set `NODE_EXTRA_CA_CERTS` to its file.
- **Checks from the location have no results.** No runner with that token is running, or all of them are busy. The location shows how many checks are waiting.
- **After a restart of Opsvorn, a check is missing.** Waiting work is kept in memory. Opsvorn hands it out again at the monitor's next interval.
- **Several Opsvorn servers behind one address.** Runner traffic has to reach the leading one. See [Several instances](self-hosting.md#several-instances).
