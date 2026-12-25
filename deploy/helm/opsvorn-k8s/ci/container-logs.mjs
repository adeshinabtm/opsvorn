#!/usr/bin/env node
// Sample container log lines for the node collector's transform/container_logs processor, and what
// must come out of it. check.sh runs the real collector between the two steps:
//   node container-logs.mjs write <dir>    writes kubelet-style log files under <dir>/pods
//   node container-logs.mjs verify <dir>   checks the file exporter output in <dir>/out.json
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// check.sh waits for both end markers before it stops the collector
const END = 'opsvorn transform check: end of';

const at = '2026-12-13T14:43:30.953123456Z';
// [stream, line, severity_text the collector must set ('' = none), JSON line (keeps no attributes)]
const cri = [
  ['stdout', '{"level":"warn","msg":"payment provider slow","latency_ms":2380}', '', true],
  ['stdout', ' {"level":30,"msg":"pino line with leading space"}', '', true],
  ['stderr', 'WARN heap usage 497MiB of 512MiB limit', 'WARN', false],
  ['stderr', 'FATAL: JavaScript heap out of memory', 'FATAL', false],
  ['stdout', 'error | upstream connect error', 'error', false],
  ['stderr', '2026-12-13 14:43:25,123 ERROR report: ledger sync failed after 3 attempts', 'ERROR', false],
  ['stdout', '2026-12-13T14:43:25.123Z  WARN 1 --- [main] o.s.b.w.e.tomcat.TomcatWebServer : slow start', 'WARN', false],
  ['stdout', '2026/12/13 14:43:25 [error] 31#31: *7 connect() failed (111: Connection refused)', 'error', false],
  ['stdout', '2026-12-13T14:43:25.123Z [warning  ] cache miss ratio high      ratio=0.42', 'warning', false],
  ['stderr', 'time="2026-12-13T14:43:25Z" level=warning msg="disk almost full" path=/data', 'warning', false],
  ['stderr', 'level=error ts=2026-12-13T14:43:25.123Z caller=scrape.go:1310 msg="scrape failed"', 'error', false],
  ['stderr', 'time=2026-12-13T14:43:25.123Z level=DEBUG source=main.go:42 msg="cache warm"', 'DEBUG', false],
  ['stderr', 'E1213 14:43:25.123456       1 reflector.go:158] "Unhandled Error" err="watch closed"', 'ERROR', false],
  ['stderr', 'W1213 14:43:25.123456       1 warnings.go:70] v1 Endpoints is deprecated', 'WARN', false],
  ['stderr', 'I1213 14:43:25.123456       1 server_linux.go:66] "Using iptables proxy"', 'INFO', false],
  ['stdout', 'starting checkout 1.8.2 on :8080', '', false],
  ['stdout', 'information about the next release', '', false],
  ['stdout', 'Errors: 0 of 3 batches failed', '', false],
  ['stdout', 'user said level=error in a chat message', '', false],
  ['stdout', 'level=info msg="retrying after level=error"', 'info', false],
  ['stdout', `${END} cri`, '', false],
];
const docker = [
  ['stdout', '[INFO] plugin/reload: Running configuration SHA512 = 591cf328', 'INFO', false],
  ['stdout', '[ERROR] plugin/errors: 2 ledger-db.shop.svc. A: read udp 10.0.1.57:41503->10.0.0.2:53: i/o timeout', 'ERROR', false],
  ['stdout', '{"severity":"ERROR","message":"json through the docker driver"}', '', true],
  ['stdout', `${END} docker`, '', false],
];

const files = {
  'shop_checkout-7d9f8b6c5-zz9qp_0d6e3c1a-5b8f-4e2d-9a7c-3f1b2c4d5e6f/checkout/7.log': cri.map(
    ([stream, line]) => `${at} ${stream} F ${line}\n`,
  ),
  'kube-system_coredns-787d4945fb-4xk9s_7a1c2e3d-4b5f-4a6e-8d7c-9b0a1f2e3d4c/coredns/0.log': docker.map(
    ([stream, line]) => `${JSON.stringify({ log: `${line}\n`, stream, time: '2026-12-13T14:43:30.953Z' })}\n`,
  ),
};

const [mode, dir] = process.argv.slice(2);
if (!dir || (mode !== 'write' && mode !== 'verify')) {
  console.error('usage: container-logs.mjs write|verify <dir>');
  process.exit(2);
}

if (mode === 'write') {
  for (const [path, lines] of Object.entries(files)) {
    mkdirSync(`${dir}/pods/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true });
    writeFileSync(`${dir}/pods/${path}`, lines.join(''));
  }
  process.exit(0);
}

const records = [];
for (const line of readFileSync(`${dir}/out.json`, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  for (const rl of JSON.parse(line).resourceLogs ?? []) {
    for (const sl of rl.scopeLogs ?? []) {
      for (const r of sl.logRecords ?? []) {
        records.push({
          body: r.body?.stringValue,
          scope: [sl.scope?.name, sl.scope?.version].filter(Boolean).join(' '),
          severity: r.severityText ?? '',
          attributes: Object.fromEntries((r.attributes ?? []).map((a) => [a.key, Object.values(a.value)[0]])),
        });
      }
    }
  }
}

const failures = [];
for (const [stream, line, severity, json] of [...cri, ...docker]) {
  const matches = records.filter((r) => r.body === line);
  if (matches.length !== 1) {
    failures.push(`${JSON.stringify(line)}: ${matches.length} records with this body`);
    continue;
  }
  const r = matches[0];
  const attributes = json ? {} : { 'log.iostream': stream };
  // Opsvorn turns a scope name into an attribute, which would stop it from parsing JSON lines
  if (r.scope) failures.push(`${JSON.stringify(line)}: scope ${JSON.stringify(r.scope)}, want none`);
  if (r.severity !== severity) failures.push(`${JSON.stringify(line)}: severity ${JSON.stringify(r.severity)}, want ${JSON.stringify(severity)}`);
  if (JSON.stringify(r.attributes) !== JSON.stringify(attributes)) {
    failures.push(`${JSON.stringify(line)}: attributes ${JSON.stringify(r.attributes)}, want ${JSON.stringify(attributes)}`);
  }
}
if (records.length !== cri.length + docker.length) failures.push(`${records.length} records, want ${cri.length + docker.length}`);
for (const f of failures) console.error(`  ${f}`);
if (failures.length) process.exit(1);
console.log(`  ${records.length} container log lines transformed as expected`);
