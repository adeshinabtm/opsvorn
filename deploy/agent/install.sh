#!/bin/sh
# Installs the Opsvorn Agent on Linux as a systemd service, or updates the one already installed.
#
#   curl -fsSL https://opsvorn.example.com/install/agent.sh | sudo env \
#     OPSVORN_URL=https://opsvorn.example.com OPSVORN_INGEST_KEY=vgi_... sh
#
# Optional settings:
#   OPSVORN_LOG_FILES   nginx=/var/log/nginx/*.log,shop:ruby=/srv/shop/app.log
#                       (service=path or service:source=path, both names are optional)
#   OPSVORN_JOURNAL     true collects the systemd journal
#   OPSVORN_TAGS        role:web,team:payments
#   OPSVORN_ENV, OPSVORN_SERVICE, OPSVORN_HOSTNAME, OPSVORN_CLOUD_PROVIDER, OPSVORN_CLOUD_REGION,
#   OPSVORN_OTLP_PORT, OPSVORN_OTLP_HOST (172.17.0.1 also lets Docker containers send telemetry)
#   OPSVORN_GRPC_PORT, OPSVORN_TRACING_PORT, OPSVORN_STATSD_PORT
#                       4317 for OpenTelemetry over gRPC, 8126 for Datadog's tracing libraries and
#                       8125 for StatsD unless you choose other ones, 0 turns one off
#   OPSVORN_SCRAPE      payments=http://localhost:9102/metrics,http://10.0.0.4:9100/metrics
#                       (Prometheus endpoints this machine can reach, the name is optional)
#   OPSVORN_SYSLOG_PORT, OPSVORN_GRAPHITE_PORT, OPSVORN_NETFLOW_PORT, OPSVORN_TRAPS_PORT
#                       receive syslog, Graphite metrics, network flows and SNMP traps
#   OPSVORN_LISTEN_HOST 0.0.0.0 receives from other machines too. Anyone who reaches these ports
#                       can send data, so allow only your own devices in the firewall.
#   OPSVORN_GRAPHITE_TEMPLATES
#   OPSVORN_WORKLOAD_SECURITY
#                       true reports programs that start, changes to important files, ports that
#                       open and kernel modules. The agent may then read, but not write, every
#                       file and process of this machine.
#   OPSVORN_WATCH_FILES /srv/shop/config/*.yml,/etc/nginx/nginx.conf (more files to watch)
# A setting you leave out keeps the value it has in /etc/opsvorn-agent/agent.env.
#
# Remove the agent and everything it wrote:
#   curl -fsSL https://opsvorn.example.com/install/agent.sh | sudo sh -s -- --uninstall
set -eu
umask 022

NAME=opsvorn-agent
DIR=/opt/$NAME
CONFIG=/etc/$NAME/agent.env
UNIT=/etc/systemd/system/$NAME.service
SETTINGS='OPSVORN_URL OPSVORN_INGEST_KEY OPSVORN_ENV OPSVORN_SERVICE OPSVORN_TAGS OPSVORN_LOG_FILES OPSVORN_JOURNAL OPSVORN_HOSTNAME OPSVORN_CLOUD_PROVIDER OPSVORN_CLOUD_REGION OPSVORN_OTLP_PORT OPSVORN_OTLP_HOST OPSVORN_GRPC_PORT OPSVORN_TRACING_PORT OPSVORN_STATSD_PORT OPSVORN_SCRAPE OPSVORN_SYSLOG_PORT OPSVORN_GRAPHITE_PORT OPSVORN_GRAPHITE_TEMPLATES OPSVORN_NETFLOW_PORT OPSVORN_TRAPS_PORT OPSVORN_LISTEN_HOST OPSVORN_WORKLOAD_SECURITY OPSVORN_WATCH_FILES'

# Used when the machine has no recent Node.js of its own.
NODE_VERSION=v22.24.0
NODE_SHA256_X64=041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463
NODE_SHA256_ARM64=c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85

say() { printf '%s\n' "$*"; }
fail() {
  say "Opsvorn Agent: $*" >&2
  exit 1
}

[ "$(id -u)" = 0 ] || fail 'run this script as root, for example with sudo.'
[ "$(uname -s)" = Linux ] || fail 'this script supports Linux. On other systems, run opsvorn-agent.mjs with Node.js 20.19 or later.'
[ -d /run/systemd/system ] || fail 'this script needs systemd. Without it, run opsvorn-agent.mjs with Node.js 20.19 or later.'

if [ "${1-}" = --uninstall ]; then
  systemctl disable --now "$NAME" 2>/dev/null || true
  rm -rf "$UNIT" "$DIR" "/etc/$NAME" "/var/lib/$NAME"
  systemctl daemon-reload
  ! getent passwd "$NAME" >/dev/null || userdel "$NAME"
  say 'The Opsvorn Agent is removed. Its host leaves the inventory once it stops reporting.'
  exit 0
fi

# What this machine already uses, or nothing.
current() { [ ! -f "$CONFIG" ] || sed -n "s/^$1=//p" "$CONFIG" | tail -n 1; }
setting() {
  value=$(printenv "$1" || true)
  [ -n "$value" ] || value=$(current "$1")
  printf '%s' "$value"
}

url=$(setting OPSVORN_URL)
url=${url%/}
[ -n "$url" ] || fail 'set OPSVORN_URL to the address of your workspace, such as https://opsvorn.example.com.'
key=$(setting OPSVORN_INGEST_KEY)
[ -n "$key" ] || fail 'set OPSVORN_INGEST_KEY to an ingest key (vgi_...) from Data sources > Keys.'
command -v curl >/dev/null || fail 'install curl first.'

# Nothing on the machine changes before the workspace has accepted the key.
status=$(printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -sS -K - -o /dev/null -w '%{http_code}' "$url/api/v1/validate") || fail "could not reach $url."
case $status in
  200) ;;
  401 | 403) fail "$url refused the ingest key. Create one in Data sources > Keys." ;;
  *) fail "$url answered with HTTP $status. Is it the address of your workspace?" ;;
esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

say "Downloading the agent from $url"
curl -fsSL --retry 3 "$url/install/opsvorn-agent.mjs" -o "$work/$NAME.mjs" || fail "could not download $url/install/opsvorn-agent.mjs."

recent() { "$1" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 20 || (major === 20 && minor >= 19) ? 0 : 1)' 2>/dev/null; }
node=
for candidate in /usr/bin/node /usr/local/bin/node "$DIR/node"; do
  if [ -x "$candidate" ] && recent "$candidate"; then
    node=$candidate
    break
  fi
done
if [ -z "$node" ]; then
  case $(uname -m) in
    x86_64 | amd64) arch=x64 sum=$NODE_SHA256_X64 ;;
    aarch64 | arm64) arch=arm64 sum=$NODE_SHA256_ARM64 ;;
    *) fail "install Node.js 20.19 or later first: there is no ready-made version for $(uname -m)." ;;
  esac
  command -v tar >/dev/null || fail 'install tar first (or Node.js 20.19 or later).'
  archive=node-$NODE_VERSION-linux-$arch
  say "Downloading Node.js $NODE_VERSION"
  curl -fsSL --retry 3 "https://nodejs.org/dist/$NODE_VERSION/$archive.tar.gz" -o "$work/node.tar.gz" || fail 'could not download Node.js. Install Node.js 20.19 or later, then run this script again.'
  printf '%s  %s\n' "$sum" "$work/node.tar.gz" | sha256sum -c - >/dev/null || fail 'the Node.js download is damaged. Run this script again.'
  tar -xzf "$work/node.tar.gz" -C "$work" "$archive/bin/node"
  recent "$work/$archive/bin/node" || fail "Node.js $NODE_VERSION does not run on this system. It needs glibc 2.28 or later, as in Amazon Linux 2023, Debian 10, RHEL 8 and Ubuntu 20.04."
  install -d -m 755 "$DIR"
  install -m 755 -o root -g root "$work/$archive/bin/node" "$DIR/node"
  node=$DIR/node
fi

getent passwd "$NAME" >/dev/null || useradd --system --user-group --no-create-home --home-dir "/var/lib/$NAME" --shell /usr/sbin/nologin "$NAME"
# These groups may read the logs in /var/log.
for group in adm systemd-journal; do
  ! getent group "$group" >/dev/null || usermod -aG "$group" "$NAME"
done

(
  umask 077
  for name in $SETTINGS; do
    value=$(setting "$name")
    [ "$name" != OPSVORN_URL ] || value=$url
    [ -z "$value" ] || printf '%s=%s\n' "$name" "$value"
  done >"$work/agent.env"
)
install -d -m 755 "$DIR" "/etc/$NAME"
install -m 600 -o root -g root "$work/agent.env" "$CONFIG"
install -m 644 -o root -g root "$work/$NAME.mjs" "$DIR/$NAME.mjs"

rights=
# Many network devices only send to ports that are reserved for the system, such as 514 for syslog.
for name in $SETTINGS; do
  case $name in *_PORT) value=$(setting "$name") ;; *) continue ;; esac
  case $value in '' | 0 | *[!0-9]*) ;; *) [ "$value" -ge 1024 ] || rights=CAP_NET_BIND_SERVICE ;; esac
done
# Other users' processes and files such as /etc/shadow are closed to everyone else.
case $(setting OPSVORN_WORKLOAD_SECURITY) in [Tt]rue | TRUE | [Yy]es | YES | [Oo]n | ON | 1) rights="$rights CAP_SYS_PTRACE CAP_DAC_READ_SEARCH" ;; esac

cat >"$UNIT" <<UNIT
[Unit]
Description=Opsvorn Agent
Wants=network-online.target
After=network-online.target

[Service]
User=$NAME
EnvironmentFile=$CONFIG
Environment=OPSVORN_STATE_DIR=/var/lib/$NAME
ExecStart=$node $DIR/$NAME.mjs
StateDirectory=$NAME
StateDirectoryMode=0700
Restart=always
RestartSec=5
${rights:+AmbientCapabilities=$rights}
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable "$NAME" >/dev/null 2>&1
started=$(date +%s)
systemctl restart "$NAME"

readable() { runuser -u "$NAME" -- test -r "$1"; }
printf '%s\n' "$(setting OPSVORN_LOG_FILES)" | tr -d '[]"' | tr ',' '\n' | sed 's/^ *//; s/ *$//; s/^[A-Za-z0-9_.:-]*=//; /^$/d' | while IFS= read -r pattern; do
  found=
  IFS=
  for file in $pattern; do
    [ -e "$file" ] || continue
    found=yes
    dir=$(dirname "$file")
    if ! readable "$file" || { [ "$file" != "$pattern" ] && ! readable "$dir"; }; then
      say "Note: the agent may not read $file. Allow this, also for files created later, with:"
      say "  setfacl -m u:$NAME:rx,d:u:$NAME:r $dir && setfacl -m u:$NAME:r $pattern"
      break
    fi
  done
  [ -n "$found" ] || say "Note: $pattern does not exist yet. Its lines are collected once it does."
done

port=$(setting OPSVORN_OTLP_PORT)
port=${port:-4318}
tries=0
until curl -s "http://127.0.0.1:$port/healthz" | grep -q '"lastReport":[1-9]'; do
  tries=$((tries + 1))
  systemctl is-active --quiet "$NAME" || tries=$((tries + 10))
  if [ "$tries" -ge 30 ]; then
    journalctl "_SYSTEMD_UNIT=$NAME.service" --since="@$started" --no-pager -o cat | uniq >&2 || true
    fail "the agent is installed but could not report to $url. Check the messages above, change $CONFIG and run: systemctl restart $NAME"
  fi
  sleep 1
done

say "The Opsvorn Agent is running and reporting to $url."
say "Applications on this machine can send OpenTelemetry to http://127.0.0.1:$port."
statsd=$(setting OPSVORN_STATSD_PORT)
case ${statsd:-8125} in *[!0-9]* | 0) ;; *) say "StatsD goes to 127.0.0.1, UDP port ${statsd:-8125}." ;; esac
# Such as a port that another program uses.
journalctl "_SYSTEMD_UNIT=$NAME.service" --since="@$started" --no-pager -o cat | grep -E '^Receiving .*: |^This machine has no address ' | sort -u | sed 's/^/Note: /' || true
say "Settings: $CONFIG (then: systemctl restart $NAME). Messages: journalctl -u $NAME"
