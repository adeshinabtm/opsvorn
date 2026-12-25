# Opsvorn private location runner

Runs your workspace's checks from your own network: uptime, API and browser tests, load tests and
RPA bots. It only makes outbound HTTPS requests to your workspace, so it needs no open ports.

Create a location on the **Locations** page to get a runner token, then:

```sh
export OPSVORN_URL=https://opsvorn.example.com
export OPSVORN_RUNNER_TOKEN=vgr_...
node opsvorn-runner.mjs
```

Browser tests and RPA bots also need Chromium. Install it once into this folder (on Linux, add
`--with-deps` as root to install its system libraries):

```sh
node opsvorn-runner.mjs install-browser
```

To run it in a container, build the `Dockerfile` in this folder.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPSVORN_URL` | | Your workspace address |
| `OPSVORN_RUNNER_TOKEN` | | Runner token of the location (`vgr_...`) |
| `OPSVORN_RUNNER_CONCURRENCY` | `10` | Checks at once |
| `OPSVORN_RUNNER_TASK_CONCURRENCY` | `2` | Load tests, bots and test runs at once, 0 to 20. 0 takes none |
| `OPSVORN_BROWSER_PATH` | | An installed Chrome or Chromium to use instead |
| `OPSVORN_RUNNER_HOST_METRICS` | `true`, `false` in the container image | Report this host's CPU, memory, disk and network |
| `OPSVORN_HOSTNAME` | host name | Name of this host under Infrastructure |
| `OPSVORN_HOST_TAGS` | | Host tags, such as `team:web,site:oslo` |

The runner also reads these from a `.env` file in its working directory. It needs Node.js 20.19 or
newer. Ping monitors use the system's `ping` command, and network path tests use `traceroute`.

Run several runners with the same token for redundancy: each check runs once. To upgrade, download
the archive again and restart the runner.
