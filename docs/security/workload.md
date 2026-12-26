# Workload protection

The [Opsvorn Agent](../telemetry/ingest.md#opsvorn-agent) can watch what happens on your Linux
machines: which programs start, which important files change, which ports open and which kernel
modules load. Every event is stored as a log. Detection rules turn the ones that matter into
[security signals](siem.md), and serious signals page whoever is on call.

The agent only reads. It never ends a program, blocks a connection or undoes a change.

- [Switch it on](#switch-it-on): [Linux](#linux), [Docker](#docker), [Kubernetes](#kubernetes)
- [What the agent reports](#what-the-agent-reports)
- [See programs that run for an instant](#see-programs-that-run-for-an-instant)
- [Watch your own files](#watch-your-own-files)
- [Detection rules](#detection-rules)
- [Alerts from Falco](#alerts-from-falco)
- [What leaves the machine](#what-leaves-the-machine)
- [Limits](#limits)

## Switch it on

It is one setting of the agent, `OPSVORN_WORKLOAD_SECURITY=true`. **Security → Workload protection →
Set up** shows these commands with the address of your Opsvorn.

### Linux

```bash
curl -fsSL https://opsvorn.example.com/install/agent.sh | sudo env \
  OPSVORN_URL=https://opsvorn.example.com \
  OPSVORN_INGEST_KEY=vgi_… \
  OPSVORN_WORKLOAD_SECURITY=true sh
```

A setting you leave out keeps the value it has, so on a machine that already runs the agent
`OPSVORN_WORKLOAD_SECURITY=true` is enough. The installer lets the service read every process and
file (`CAP_SYS_PTRACE` and `CAP_DAC_READ_SEARCH`); the agent itself keeps running as its own user.

### Docker

The Opsvorn image contains the agent. This container watches the whole host, including the programs
in other containers:

```bash
docker run -d --name opsvorn-agent --restart unless-stopped \
  --user 0 --pid host --network host --no-healthcheck \
  --cap-add SYS_PTRACE --security-opt apparmor=unconfined \
  -v /:/host:ro -v opsvorn-agent:/state \
  -e OPSVORN_URL=https://opsvorn.example.com \
  -e OPSVORN_INGEST_KEY=vgi_… \
  -e OPSVORN_WORKLOAD_SECURITY=true \
  -e OPSVORN_HOST_ROOT=/host \
  -e OPSVORN_STATE_DIR=/state \
  ghcr.io/adeshinabtm/opsvorn node dist/agent/opsvorn-agent.mjs
```

### Kubernetes

The set-up page has a DaemonSet that runs the same container on every node. It needs `hostPID`, the
host's files read-only and the `SYS_PTRACE` capability, so its namespace has to allow privileged pods.

## What the agent reports

| Event (`@evt.name`) | When |
| --- | --- |
| `process_start` | A program starts. With its command line, user, the programs that started it, its container, and the connection when a shell's input and output are one |
| `file_create`, `file_write`, `file_delete` | A watched file appears, changes or goes away. With checksum, size, rights and owner, now and before |
| `file_attributes` | Only the rights or the owner of a watched file changed |
| `package_update` | Many system programs changed together with the package database. One event instead of hundreds |
| `listen` | A port opens. With the program, and whether only the machine itself or the network reaches it |
| `module_load` | A kernel module loads. With whether it is signed |
| `workload_report` | Every five minutes: what the agent watched, and how much it left out |

These files are watched from the start:

| Kind (`@file.kind`) | Files |
| --- | --- |
| `accounts` | `/etc/passwd`, `/etc/shadow`, `/etc/group`, `/etc/sudoers` and `sudoers.d` |
| `login` | SSH server settings, PAM, `authorized_keys` of every user in `/root` and `/home` |
| `startup` | Cron, systemd services, `init.d`, shell profiles, modules to load |
| `libraries` | `/etc/ld.so.preload`, `/etc/ld.so.conf` and `ld.so.conf.d` |
| `network` | `/etc/hosts`, `/etc/nsswitch.conf` |
| `programs` | Everything in `/bin`, `/sbin`, `/usr/bin`, `/usr/sbin`, `/usr/local/bin` and `/usr/local/sbin` |
| `own` | What you add yourself |

The events are logs with `source:workload`. In **Logs** you can search them like all others:

```text
source:workload @evt.name:process_start @usr.name:root @process.ancestors:nginx
source:workload @file.path:*authorized_keys
source:workload @evt.name:listen @network.reach:network
```

**Security → Workload protection → Activity** lists them with the most useful filters, and
`GET /api/v1/workload/overview?from=<ms>&to=<ms>` returns the machines, their numbers and their open
signals.

## See programs that run for an instant

By itself the agent looks at the running programs ten times a second, so it can miss a program that
ends sooner. The report counts how many it only noticed by their number. On machines with the Linux
audit system, two rules make the kernel write down every program that starts:

```text
# /etc/audit/rules.d/opsvorn.rules, then: sudo augenrules --load
-a always,exit -F arch=b64 -S execve,execveat -F key=opsvorn-exec
-a always,exit -F arch=b32 -S execve,execveat -F key=opsvorn-exec
```

The agent finds `/var/log/audit/audit.log` on its own and then reports programs from both places once.

## Watch your own files

`OPSVORN_WATCH_FILES` takes absolute paths, separated by commas. A path may contain `*`:

```bash
OPSVORN_WATCH_FILES='/srv/shop/config/*.yml,/opt/pay/bin/*'
```

A change opens no signal by itself. Write a [detection rule](siem.md) for
`source:workload @file.kind:own` if it should.

## Detection rules

The content pack **Programs and files** has 23 rules. They look at one machine at a time and fire at
the first event. Search for `workload` on **Detection rules** to see this pack. You can change the
rules, turn them off, silence them for a while or copy them.

| Severity | Rules |
| --- | --- |
| Critical | Shell with a network connection as its input. Library set to load into every program |
| High | Web server or database started a shell. Program runs without a file on disk. Sudo rights changed. System program changed outside of an update. Program now runs with the rights of its owner. Logs or command history removed |
| Medium | Program started from a temporary folder. Sign-in settings, scheduled jobs or services changed. Unsigned kernel module. Cloud credentials requested by hand. Downloaded script run at once. Scanner or password cracker started. Falco raised an alert |
| Low | User accounts changed. Commands added that run when someone signs in. Package installed or shell opened in a running container |
| Info | New port open to the network |

High and critical signals page the [security service](siem.md). The others wait in **Security
signals** and go to notification channels, if you want.

## Alerts from Falco

If [Falco](https://falco.org) already watches system calls on your machines, let it post its alerts
to Opsvorn:

```yaml
# /etc/falco/falco.yaml
json_output: true
http_output:
  enabled: true
  url: https://opsvorn.example.com/v1/input/vgi_…
```

Each alert becomes a log with `source:falco`, its priority as the status and the same attributes for
processes, users, files and containers as the agent's events. An alert of priority Warning or worse
opens a signal.

## What leaves the machine

Command lines, paths, names of users, checksums and the numbers above. What is inside a file never
leaves the machine. Passwords, tokens and keys in command lines are replaced with `***` before
anything is sent, also when they are part of an address or a header. Your
[sensitive data rules](../telemetry/pipelines.md#sensitive-data-scanner) apply to the logs as well.

## Limits

- Linux only. On other systems the agent says so and goes on with its other work.
- The agent uses a twentieth of one processor at most to look at programs.
- The same event is told once in ten minutes, with `repeated` as the number of times it happened
  again. At most 20 events a second are sent, 500 at once; the report counts what was skipped.
- Files up to 64 MB are compared by checksum, larger ones by size and time.
- The agent sees that a program started, not each system call it makes. For that, use Falco.
