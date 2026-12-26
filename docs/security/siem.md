# Cloud SIEM

Opsvorn's Cloud SIEM runs detection rules over the logs Opsvorn already stores. It ships 66 rules, and
you can write your own. Each rule covers a source: AWS CloudTrail, the Kubernetes audit log, Okta,
Linux hosts (sshd, sudo, auditd), programs and files of your machines ([workload protection](workload.md)),
web access logs, Opsvorn's own audit log, or threat intel lists matched against any log. A rule that fires opens a **security signal**. The signal holds the
matching logs, the entities involved (users, IPs, hosts, services, resources) and its MITRE ATT&CK
tactic and technique, plus a timeline of detections, triage and pages.

Signals use the on-call side of Opsvorn. A high or critical signal pages the security service
through `createAlert`, so escalation policies, schedules, acknowledgement and contact methods all
apply. Lower severities go to notification channels. Nothing new has to be deployed: if logs reach
Opsvorn's intake (Datadog, OTLP, Loki, syslog through a collector…), the rules can read them.

| Where | What |
| --- | --- |
| `apps/server/src/security/siem/` | Rule catalog, evaluators, engine, signals, threat intel, suppressions, investigator, audit forwarder and background loops |
| `apps/server/src/api/security.ts` | REST API under `/api/v1/security` |
| `apps/server/src/shared/siem.ts` | Types shared with the web app (`@shared/siem`): rule definitions, settings, content packs, MITRE tactics and techniques |
| `apps/web/src/pages/security/` | UI under `/security` |
| `apps/server/test/siem-*.test.ts` | Tests |
| `apps/server/scripts/demo-siem.ts` | Demo data: a week of security logs with an account takeover in progress (also part of `pnpm demo`) |
| `apps/server/scripts/dev-siem.ts` | Dev server with the demo data, live attack traffic and a local webhook that prints every page |

```mermaid
flowchart LR
  src[Okta / CloudTrail / k8s audit /<br>sshd, sudo, auditd / nginx…] -->|log intake| L[(logs)]
  AL[(audit_log)] -->|siem-audit-forwarder loop| L
  L --> E[siem-rules loop<br>engine.ts]
  R[(siem_rules)] --> E
  S[(siem_suppressions)] -->|drop matching logs| E
  I[(siem_intel_*)] -->|IPs, CIDRs, domains| E
  ST[(siem_rule_state)] <-->|learned values,<br>last login places| E
  E -->|detections| SG[(siem_signals<br>events, entities)]
  SG -->|high / critical| A[createAlert<br>security service]
  A --> P[escalation policy → on-call → pages]
  SG -->|medium and up| N[notification channels]
  API["/api/v1/security"] --> SG
  API --> R
```

The files in `security/siem/`:

| File | Does |
| --- | --- |
| `catalog.ts`, `workload-rules.ts` | The 66 out-of-the-box rules. Each has a stable `key`, so catalog updates reach copies nobody edited |
| `rules.ts` | Validation, CRUD, versions, import and export, clone and restore-default, content packs |
| `engine.ts` | Runs each enabled rule over the logs since its cursor. Also previews and backtests (nothing stored) |
| `evaluators.ts`, `detect.ts` | One evaluator per rule type. `detect.ts` holds the pure math (sliding windows, anomaly scores, sequences, travel speed) |
| `logs.ts` | Log access for rules: matching logs, grouped counts and entity extraction |
| `state.ts` | Learned state of stateful rules. Live runs persist it; backtests use a scratch copy |
| `signals.ts` | Turns detections into signals, merges repeats, pages and notifies, triage, the signal explorer |
| `suppressions.ts` | Queries whose logs never count for a rule (or for every rule), until they expire |
| `intel.ts`, `geo.ts` | Threat intel lists, CSV import and matching. IP parsing, CIDRs and offline country centroids |
| `investigate.ts` | Overview, MITRE ATT&CK coverage, content packs and the entity investigator |
| `forwarder.ts` | Copies the Opsvorn audit log into logs as `source:opsvorn-audit` |
| `settings.ts`, `runtime.ts` | Settings; the background loops |

## Setting it up

1. **Send security logs.** Any intake works. Rules match on `source` and on attributes, so keep
   the original JSON (CloudTrail records, Okta system log events, Kubernetes audit events) as the
   log's attributes. The [content packs](#content-packs) list the attributes each source needs. For
   example, with the Datadog-compatible intake and an ingest key (see
   [ingest.md](../telemetry/ingest.md)):

   ```bash
   curl -X POST "$OPSVORN/api/v2/logs" -H "DD-API-KEY: vgi_…" -H 'content-type: application/json' -d '[{
     "ddsource": "okta", "service": "okta", "message": "User login to Okta",
     "eventType": "user.session.start", "outcome": {"result": "FAILURE", "reason": "INVALID_CREDENTIALS"},
     "actor": {"alternateId": "kj@acme.example", "type": "User"},
     "client": {"ipAddress": "203.0.113.77", "geographicalContext": {"country": "Romania"}}
   }]'
   ```

   Host logs need the `evt`, `usr`, `network` and `process` attributes the Linux pack lists. A
   log pipeline (see [logs.md](../telemetry/logs.md#pipelines)) can parse raw `auth.log` lines
   into them.

2. **Choose who hears about signals** under **Security → Settings**:
   - the on-call **service** to page,
   - the severity that pages (default high and above),
   - the **notification channels** for signals that do not page, and their minimum severity
     (default medium).

   Until a service is set, nobody is paged. Signals that would page then go to the channels.

3. **Turn on content packs.** Every built-in rule is enabled by default. A rule with no matching
   logs costs one cheap query per run. **Security → Content packs** shows which sources send logs
   and turns a whole pack on or off.

4. **Add threat intel** (optional). Create a list under **Security → Threat intel** and paste or
   upload IPs, networks and domains. The two `intel-*` rules match them against every log.

5. **Triage signals** under **Security → Signals**. Set a signal under review and assign it, page
   someone by hand, comment, or archive it with a reason. Tune noisy rules with
   [suppressions](#suppressions) rather than turning them off.

## Detection rules

A rule is a **definition** plus metadata: severity, MITRE tactic and technique, description,
Markdown triage steps shown on every signal, tags, content pack and notify mode. Rule queries use
the [log search syntax](../telemetry/logs.md#searching-logs): `source:okta
@eventType:user.session.start @outcome.result:FAILURE`.

| Type | Fires when | Example built-in |
| --- | --- | --- |
| `threshold` | The `count` of matching logs, or the `cardinality` of a field, per group (up to three group-by fields) passes a threshold within a sliding window. Severity `cases` raise the severity at higher values | `okta-password-spraying`: one IP fails for 10 or more distinct users in 10 minutes |
| `new_value` | A field shows a value its group has never shown. Each group learns quietly for `learningDays` first. Values unseen for `forgetDays` are forgotten | `linux-new-sudo-user`: a user who has never run sudo on that host does |
| `anomaly` | A bucket's count (or the sum of a numeric field) is more than `sensitivity` standard deviations above the group's baseline over the last `baselineHours`, and at least `minValue` | `web-data-exfiltration`: one client receives far more bytes than usual |
| `impossible_travel` | Two successful logins by one user are too far apart for the time between them (faster than `maxSpeedKmh`, further than `minDistanceKm`). Uses coordinates when present, else the country centroid | `okta-impossible-travel` |
| `sequence` | Ordered steps happen for the same entity within `withinMinutes`, each at least `minCount` times. Each step names its own entity field | `okta-brute-force-success`: 5 failures, then a success, for one user |
| `threat_intel` | A field in the log holds an IP, a network or a domain from an enabled intel list. Domains match their subdomains, and URLs and e-mail addresses are reduced to their domain | `intel-ip-match`, `intel-domain-match` |

Other rule settings:

- **`keepAliveMinutes`** (default 60). A new detection for the same group within this time merges
  into the open signal, which raises its count and `lastSeen`.
- **`maxDurationMinutes`** (default 1440). After this, the signal stops absorbing detections and a
  new one opens.
- **`suppression`**:
  - `query`: logs matching it never count for this rule;
  - `fields` + `windowMinutes`: detections that share these field values with a recent signal
    merge into it (for example, one signal per user per day).
- **`notify`**:
  - `auto` (default): the settings decide;
  - `page`: always page;
  - `notify`: channels only;
  - `none`: record the signal quietly.

Saving a rule bumps its `version` and keeps the previous version, which can be restored. Editing a
built-in rule marks it `modified`; **Restore default** brings back the catalog version. Built-in
rules can be disabled but not deleted. Rules export and import as JSON
(`GET /security/rules/export`, `POST /security/rules/import`).

### Evaluation

The `siem-rules` loop runs every 30 seconds (first run 5 seconds after start, leader only). Each
enabled rule:

1. Evaluates the logs between its cursor and `now - evaluationDelaySeconds` (default 30 s), so
   logs that arrive a little late are still seen.
2. Works in slices of up to 15 minutes and saves its cursor after each slice. A rule that runs out
   of its 20-second budget continues on the next run.
3. Starts with the last hour of logs when it is new or enabled again. A rule more than 6 hours
   behind skips ahead and records a warning, so it does not stay behind forever.
4. Reads a window behind the slice when the type needs one: the threshold window, the anomaly
   baseline, the sequence span, the new-value and travel history. Each slice therefore sees
   complete windows.
5. Drops logs that match a suppression, then turns each detection into a signal or merges it into
   an open one.

Errors are recorded on the rule (`lastError`, shown on the rules page) and never stop the other
rules. `POST /security/run` runs every rule now. `POST /security/rules/:id/run` runs one, and
`since` re-evaluates from a past moment.

**Preview** (`POST /security/rules/preview`) shows matching logs and counts for a definition.
**Backtest** (`POST /security/rules/backtest`) runs a whole rule over up to 7 days of stored logs
and returns the signals it would have opened. It applies the same merging and suppressions, keeps
its state in scratch, and stores nothing. The rule editor runs both as you type.

## Signals

A signal has a title, a message, a severity, a status, the group that fired (`groupValues`), up
to 20 entities, MITRE tactic and technique, `count` (detections merged), `matchCount` (logs
matched), `firstSeen` and `lastSeen`, the latest sample logs, and rule-specific facts (the
distinct users, the distance and speed of a trip, the baseline of an anomaly…).

- **Status:** `open`, then `under_review`, then `archived`. Archiving takes a reason: expected
  activity, false positive, testing or maintenance, threat contained, duplicate or other. A
  detection never merges into an archived signal, so the next one opens a new signal.
- **Severity** may rise while a signal is open, for example when a brute force grows past a
  severity case. The raise is recorded on the timeline, and the signal is paged or notified again
  at the new level.
- **Timeline** (`siem_signal_events`): created, detected again (at most every 30 minutes),
  severity raised, status, assignee, comment, paged, notified.
- **Entities** come from well-known attributes (`ENTITY_FIELDS` in `shared/siem.ts`):
  - users: `@usr.email`, `@usr.name`, `@userIdentity.userName`, `@actor.alternateId`,
    `@user.username`;
  - IPs: `@network.client.ip`, `@sourceIPAddress`, `@client.ipAddress`, `@sourceIPs`;
  - `host`, `service`, and resources such as `@requestParameters.bucketName` or
    `@objectRef.name`.

### Paging and notifications

| Rule `notify` | Severity at or above **page** setting | At or above **notify** setting | Below both |
| --- | --- | --- | --- |
| `auto` | Pages the security service | Notifies the channels | Recorded only |
| `page` | Pages | Pages | Pages |
| `notify` | Notifies | Notifies | Notifies |
| `none` | Recorded only | Recorded only | Recorded only |

A page is a normal Opsvorn alert on the security service:

- summary `[Security] <signal title>`, source `siem`, dedup key `siem:<signal id>`;
- severity critical → critical, high → high, medium → warning, lower → info;
- the signal's message, entities, MITRE mapping and a link back to the signal.

The alert then follows the service's escalation policy, and the signal links to it. If paging
fails, or no service is set, the signal goes to the notification channels instead. Responders can
also page any service from a signal by hand (`POST /security/signals/:id/page`).

## Suppressions

A suppression is a log query plus an optional rule. Logs matching it never count, for that rule
or for every rule, until it expires. Use suppressions for authorised pentests, a backup robot, a
scanner you run yourself, or a noisy test account. Each suppression has a name, a reason and an
optional expiry. Suppressions apply on the next run and do not change existing signals.

A rule's own `suppression.query` does the same thing for that rule alone and is stored with the
rule.

## Threat intel

Indicator lists hold IP addresses, CIDR networks and domains, each with an optional threat name,
confidence and description. Values are normalized: canonical IPs, lowercase domains, and defanged
forms such as `1.2.3[.]4`, `evil[.]com` and `hxxp://` are accepted. A list has a severity that
signals from it inherit, and it can be disabled.

- **Add:** paste values, or import a CSV. Each line holds an indicator, optionally followed by
  threat, confidence (0–100) and description. A header row (`value`, `ip`, `domain`, `threat`…)
  is detected and lets the columns come in any order. Imports can replace the list.
- **Match:** `intel-ip-match` checks the IP fields (`@network.client.ip`, `@sourceIPAddress`,
  `@client.ipAddress`, `@sourceIPs`, destination IPs…). `intel-domain-match` checks DNS questions,
  HTTP hosts, full URLs and referers. Clone either rule to match other fields or only some lists.
- **Look up:** `GET /security/intel/lookup?value=` checks values against every enabled list. The
  investigator and the signal page use it for their entities.

## Content packs

Packs group rules by source and document the attributes those rules expect:

| Pack | Source query | Key attributes |
| --- | --- | --- |
| AWS CloudTrail | `source:cloudtrail` | `@eventName`, `@eventSource`, `@userIdentity.*`, `@sourceIPAddress`, `@errorCode`, `@responseElements.ConsoleLogin`, `@additionalEventData.MFAUsed`, `@requestParameters.*` |
| Kubernetes audit | `source:kubernetes.audit` | `@verb`, `@objectRef.resource`, `@objectRef.subresource`, `@objectRef.namespace`, `@user.username`, `@sourceIPs`, `@responseStatus.code` |
| Okta | `source:okta` | `@eventType`, `@outcome.result`, `@actor.alternateId`, `@client.ipAddress`, `@client.geographicalContext.country`, `@network.client.geoip.country.iso_code` |
| Linux hosts | `source:(sshd OR sudo OR auditd)` | `@evt.name`, `@evt.outcome`, `@usr.name`, `@network.client.ip`, `@process.name`, `@process.command_line` |
| Web access logs | `source:(nginx OR apache OR alb OR cloudfront)` | `@http.method`, `@http.url`, `@http.status_code`, `@http.useragent`, `@network.client.ip`, `@network.bytes_written` |
| Opsvorn audit log | `source:opsvorn-audit` | `@evt.name`, `@evt.outcome`, `@usr.email`, `@opsvorn.entity_type`, `@opsvorn.entity_id`, `@opsvorn.meta` |
| Threat intel | `*` | IP, domain and URL fields of any source |

The packs page shows how many logs each pack's source query matched in the last 24 hours, so a
source that is missing or misnamed is easy to spot.

## The audit log forwarder

The `siem-audit-forwarder` loop copies new `audit_log` rows into logs every 15 seconds, as
`source:opsvorn-audit`, `service:opsvorn`. This way the `opsvorn-*` rules watch Opsvorn itself: new
admins, bursts of API keys, mass deletions, sign-in brute force.

- `@evt.name` is `<entity type>.<action>`, for example `user.create` or `api_key.create`.
  Actions that already contain a dot keep their name.
- `@evt.outcome` is `failure` when the action looks like a failure (`fail`, `denied`, `reject`,
  `invalid`, `locked`) or `meta.outcome` says so.
- The actor goes to `@usr.*`. `meta.ip` and `meta.userAgent`, when recorded, go to
  `@network.client.ip` and `@http.useragent`.

On its first run the forwarder starts 7 days back. It forwards up to 5,000 entries per run, and
**Settings** shows its cursor and last error. It can be turned off in the settings.

## Investigation

- **Overview** (`/security`): signals that need triage, open signals by severity, signals over
  time, top rules, the riskiest entities, rule health (enabled, firing, failing) and ATT&CK
  coverage.
- **Signals** (`/security/signals`): a search box over title, message, rule and entities, plus
  facets for status, severity, rule, tactic, source, entity type and assignee. Also a histogram,
  bulk triage, and sorting by last seen, first seen, severity or count.
- **Signal** (`/security/signals/:id`):
  - the message, facts and entities with their intel matches;
  - the rule's triage steps;
  - sample logs, with a link to all matching logs in the log explorer;
  - the timeline, comments, assignment, status, and a manual page.
- **MITRE ATT&CK** (`/security/mitre`): every tactic with the techniques the enabled rules cover
  and the signals of the last 30 days.
- **Entities** (`/security/entities/:type?value=…`, for example
  `/security/entities/ip?value=203.0.113.77`): one user, IP, host, service or resource across
  every signal:
  - its signals, its activity over time and its intel matches;
  - a link to its logs.

Signal lists, the overview and signal pages refresh every 30 seconds.

## Built-in rules

| Key | Name | Type | Severity | Tactic | Technique |
| --- | --- | --- | --- | --- | --- |
| `aws-root-console-login` | AWS root account console login | threshold | high | Initial Access | T1078.004 |
| `aws-console-login-without-mfa` | AWS console login without MFA | threshold | medium | Initial Access | T1078.004 |
| `aws-console-brute-force` | AWS console brute force | threshold | medium | Credential Access | T1110.001 |
| `aws-cloudtrail-logging-stopped` | AWS CloudTrail logging stopped or deleted | threshold | high | Defense Evasion | T1562.008 |
| `aws-guardduty-disabled` | AWS GuardDuty detector deleted | threshold | high | Defense Evasion | T1562.001 |
| `aws-iam-user-with-credentials` | AWS IAM user created and given credentials | sequence | high | Persistence | T1136.003 |
| `aws-admin-policy-attached` | AWS AdministratorAccess policy attached | threshold | high | Privilege Escalation | T1098.003 |
| `aws-security-group-open-to-world` | AWS security group opened to the internet | threshold | medium | Defense Evasion | T1562.007 |
| `aws-s3-bucket-made-public` | AWS S3 bucket made public | threshold | high | Collection | T1530 |
| `aws-login-new-country` | AWS console login from a new country | new_value | medium | Initial Access | T1078.004 |
| `aws-access-denied-discovery` | AWS discovery through denied API calls | threshold | medium | Discovery | T1580 |
| `aws-kms-key-deletion` | AWS KMS key scheduled for deletion | threshold | medium | Impact | T1485 |
| `k8s-exec-into-pod` | Kubernetes exec into a pod | threshold | medium | Execution | T1609 |
| `k8s-privileged-pod` | Kubernetes privileged pod created | threshold | high | Privilege Escalation | T1611 |
| `k8s-cluster-admin-binding` | Kubernetes cluster-admin role bound | threshold | high | Privilege Escalation | T1098.003 |
| `k8s-secrets-enumeration` | Kubernetes secrets enumeration | threshold | medium | Credential Access | T1552.007 |
| `k8s-anonymous-request` | Kubernetes anonymous request allowed | threshold | high | Initial Access | T1078 |
| `okta-impossible-travel` | Okta impossible travel | impossible_travel | high | Initial Access | T1078 |
| `okta-mfa-push-fatigue` | Okta MFA push fatigue | threshold | medium | Credential Access | T1621 |
| `okta-password-spraying` | Okta password spraying from one IP | threshold | high | Credential Access | T1110.003 |
| `okta-brute-force-success` | Okta brute force followed by a successful sign-in | sequence | critical | Credential Access | T1110.001 |
| `okta-mfa-factor-removed` | Okta MFA factor deactivated | threshold | medium | Persistence | T1556.006 |
| `okta-admin-privilege-granted` | Okta administrator privilege granted | threshold | high | Privilege Escalation | T1098.003 |
| `okta-login-new-country` | Okta sign-in from a new country | new_value | low | Initial Access | T1078 |
| `linux-ssh-brute-force` | SSH brute force | threshold | medium | Credential Access | T1110.001 |
| `linux-ssh-brute-force-success` | SSH brute force followed by a successful login | sequence | critical | Initial Access | T1078.003 |
| `linux-root-ssh-login` | SSH login as root | threshold | high | Lateral Movement | T1021.004 |
| `linux-reverse-shell` | Reverse shell command executed | threshold | high | Execution | T1059.004 |
| `linux-crypto-miner` | Cryptocurrency miner started | threshold | high | Impact | T1496 |
| `linux-authorized-keys-modified` | SSH authorized_keys modified | threshold | medium | Persistence | T1098.004 |
| `linux-new-sudo-user` | New user running sudo | new_value | medium | Privilege Escalation | T1548.003 |
| `web-sql-injection` | SQL injection attempts | threshold | medium | Initial Access | T1190 |
| `web-scanner-user-agent` | Vulnerability scanner detected | threshold | low | Reconnaissance | T1595.002 |
| `web-path-traversal` | Path traversal attempts | threshold | medium | Initial Access | T1190 |
| `web-client-error-anomaly` | Anomalous rate of client errors | anomaly | medium | Reconnaissance | T1595 |
| `web-data-exfiltration` | Unusual volume of data sent to one client | anomaly | high | Exfiltration | T1567 |
| `web-shell-request` | Web shell request | threshold | high | Persistence | T1505.003 |
| `opsvorn-admin-created` | Opsvorn administrator added | threshold | high | Persistence | T1136 |
| `opsvorn-api-key-burst` | Opsvorn API keys created in bulk | threshold | medium | Persistence | T1098.001 |
| `opsvorn-login-brute-force` | Opsvorn sign-in brute force | threshold | high | Credential Access | T1110 |
| `opsvorn-mass-deletion` | Opsvorn mass deletion | threshold | high | Impact | T1485 |
| `intel-ip-match` | Traffic from a threat intel IP | threat_intel | high | Command and Control | T1071.001 |
| `intel-domain-match` | Request involving a threat intel domain | threat_intel | high | Command and Control | T1071.001 |

Each rule's description and triage steps are in `catalog.ts` and on its page in the UI.

## Data model

| Table | Holds |
| --- | --- |
| `siem_rules` | Rules: `key` (built-ins only, unique), type, `definition` and `suppression` (JSON), severity, keep-alive and max duration, MITRE mapping, description, triage, tags, pack, notify mode, `builtin`/`modified`, `version`, the evaluation `cursor_at`, `active_since` (start of new-value learning), and the last run's time, duration and error |
| `siem_rule_versions` | Earlier versions: the rule as it was before each change, who changed it and when |
| `siem_rule_state` | Learned state per rule and key: values seen by new-value rules, the last login place per user for travel rules |
| `siem_signals` | Signals (see [Signals](#signals)); `suppress_key` is the merge key; `alert_id` links the page |
| `siem_signal_events` | Signal timelines |
| `siem_signal_entities` | `(signal, type, value)` with the last time seen, for the entity investigator |
| `siem_suppressions` | Name, optional rule, query, reason, enabled, expiry, author |
| `siem_intel_lists` | Name, description, enabled, severity |
| `siem_intel_indicators` | `(list, value)` with kind (`ip`, `cidr`, `domain`), threat, confidence, description |

Settings are stored in the `settings` table under `siem.settings`. The forwarder's cursor is under
`siem.audit`.

## API reference

Everything is under `/api/v1/security`. Use a session cookie or an API key
(`Authorization: Bearer vgl_…`). Reading needs the viewer role. Triage, comments and manual pages
need responder. Rules, intel, suppressions, settings and runs need admin. Changes to rules, intel,
suppressions, settings and signal status are written to the audit log, which means the forwarder
sees them as well.

```bash
H='Authorization: Bearer vgl_…'

# Open critical and high signals of the last day
curl -H "$H" "$OPSVORN/api/v1/security/signals?status=open&severity=critical,high&from=$(( ($(date +%s) - 86400) * 1000 ))"

# Take a signal, then archive it as expected activity
curl -H "$H" -X PATCH "$OPSVORN/api/v1/security/signals/$ID" -H 'content-type: application/json' \
  -d '{"status":"under_review","assigneeId":"'$ME'","comment":"Looking into it"}'
curl -H "$H" -X PATCH "$OPSVORN/api/v1/security/signals/$ID" -H 'content-type: application/json' \
  -d '{"status":"archived","archiveReason":"true_positive_benign"}'

# A custom rule: storefront admin pages requested from outside the office
curl -H "$H" -X POST "$OPSVORN/api/v1/security/rules" -H 'content-type: application/json' -d '{
  "name": "Storefront admin requests from outside the office", "severity": "medium",
  "tactic": "TA0001", "technique": "T1190",
  "definition": {"type": "threshold", "query": "source:nginx @http.url:/admin* -@network.client.ip:198.51.100.10",
    "groupBy": ["@network.client.ip"], "measure": "count", "operator": ">=", "threshold": 1, "windowMinutes": 10}
}'

# What would it have found this week?
curl -H "$H" -X POST "$OPSVORN/api/v1/security/rules/backtest" -H 'content-type: application/json' \
  -d '{"rule": { …same body… }, "from": '$(( ($(date +%s) - 7*86400) * 1000 ))'}'

# Threat intel: a list, then indicators
curl -H "$H" -X POST "$OPSVORN/api/v1/security/intel/lists" -H 'content-type: application/json' -d '{"name":"Partner feed","severity":"high"}'
curl -H "$H" -X POST "$OPSVORN/api/v1/security/intel/lists/$LIST/import" -H 'content-type: application/json' \
  -d '{"csv":"value,threat\n203.0.113.77,Credential stuffing\nbadcdn[.]example,Malware staging\n"}'

# Silence a pentest for two days
curl -H "$H" -X POST "$OPSVORN/api/v1/security/suppressions" -H 'content-type: application/json' \
  -d '{"name":"Redline pentest","query":"@network.client.ip:198.51.100.200","reason":"SEC-412","expiresAt":'$(( ($(date +%s) + 2*86400) * 1000 ))'}'

# Page the security on-call for critical signals, notify a channel for high
curl -H "$H" -X PUT "$OPSVORN/api/v1/security/settings" -H 'content-type: application/json' \
  -d '{"serviceId":"'$SERVICE'","pageMinSeverity":"critical","channelIds":["'$CHANNEL'"],"notifyMinSeverity":"high"}'
```

| Endpoint | Does |
| --- | --- |
| `GET /security/overview?from=&to=` | Counts, trend, top rules and entities, rule health, forwarder status (default: the last day) |
| `POST /security/run` | Runs every enabled rule now |
| `GET /security/signals` | List. Filters: `from`, `to` (default the last 7 days, at most 90), `q`, and comma lists `status`, `severity`, `rule`, `tactic`, `entityType`, `assignee` (`none` for unassigned), `source`; also `entity=type:value`. Plus `sort`, `limit` (max 200) and `cursor` |
| `GET /security/signals/facets`, `/histogram` | Facet counts and a histogram for the same filters (`step` in ms) |
| `GET /security/signals/:id` | Signal with timeline, samples, rule triage, intel matches and the log query |
| `PATCH /security/signals/:id` | `status`, `archiveReason`, `assigneeId`, `severity`, `comment` |
| `POST /security/signals/bulk` | The same patch for up to 500 `ids` |
| `POST /security/signals/:id/comments` | `{ text }` |
| `POST /security/signals/:id/page` | Pages `serviceId`, or the security service from the settings |
| `GET /security/rules`, `POST /security/rules` | List (with signal counts) and create |
| `GET`, `PUT`, `DELETE /security/rules/:id` | Read, replace (new version), delete. Built-in rules cannot be deleted; disable them |
| `POST /security/rules/:id/enable` | `{ enabled }` |
| `POST /security/rules/:id/clone`, `/restore-default` | Copy as a custom rule; bring back the catalog version of a built-in |
| `GET /security/rules/:id/versions`, `POST …/versions/:version/restore` | History and restore |
| `POST /security/rules/:id/run` | Runs one rule now. `since` re-evaluates from that moment |
| `POST /security/rules/validate`, `/preview`, `/backtest` | Check a rule; matching logs for a definition; signals a rule would have opened (at most 7 days) |
| `GET /security/rules/export?ids=`, `POST /security/rules/import` | JSON export and import of rules |
| `GET /security/packs`, `POST /security/packs/:pack/enable` | Content packs, with their rules and log volume; enable or disable all rules of a pack |
| `GET /security/mitre?from=&to=` | Coverage and signals per tactic and technique (default: the last 30 days) |
| `GET /security/entities?type=&q=&limit=` | Entities ranked by signals |
| `GET /security/entities/:type/:value` | One entity: signals, activity, intel matches, log query |
| `GET`, `POST /security/intel/lists`; `GET`, `PATCH`, `DELETE /security/intel/lists/:id` | Intel lists |
| `GET`, `POST /security/intel/lists/:id/indicators` | Indicators (search, cursor) and adding up to 10,000 at once (`replace` to swap the list) |
| `POST /security/intel/lists/:id/indicators/delete` | `{ values }` |
| `POST /security/intel/lists/:id/import` | `{ csv, replace? }` |
| `GET /security/intel/lookup?value=` | Up to 100 values, separated by commas or spaces |
| `GET`, `POST /security/suppressions`; `PATCH`, `DELETE /security/suppressions/:id` | Suppressions |
| `GET`, `PUT /security/settings` | Settings and the forwarder status |
| `POST /security/forwarder/run` | Forwards the audit log now (even when the forwarder is off) |

## Dev server and demo data

```bash
cd apps/server && PORT=4022 pnpm exec tsx scripts/dev-siem.ts
```

This boots an in-memory Opsvorn on port 4022 and signs up Ada (`dev@example.com` /
`opsvorn-dev-pass`, Acme) with Grace, Alan and Katherine. Their contact methods point at a local
webhook that prints every page and notification. Then it seeds the demo:

- **A normal week** for Acme. Staff sign in through Okta from London, New York and the Chicago
  office. GitHub Actions deploy to AWS, and a legacy reporting job runs. Engineers use `kubectl`
  and Helm. A storefront takes around 400 shoppers. Hosts run sudo, cron and deploys. Then there
  is the internet's usual SSH noise. This baseline is what the new-value, anomaly and travel rules
  learn from.
- **Seven incidents earlier this week**, already triaged. Each has a timeline of comments,
  assignments and archive reasons:
  - an authorised pentest (with a suppression for the rest of it);
  - MFA push fatigue that was Grace's new phone;
  - a blocked SSH brute force;
  - HTTPS opened to the world for a change request;
  - Helm reading its release secrets;
  - the legacy report signing in without MFA;
  - a password spray with no successes.
- **An account takeover in progress** in the last hour:
  - Linux: an SSH botnet gets into the bastion, adds a sudo user and an SSH key;
  - Okta: password spraying, then Katherine's password, MFA push fatigue, impossible travel;
  - AWS: AWS through Okta, access-denied discovery, a backdoor IAM user with
    AdministratorAccess, port 22 opened to the world, CloudTrail stopped, plus a legacy IAM user
    guessed in the console;
  - the storefront: a scanner, path traversal and SQL injection, then a web shell, a reverse
    shell, a crypto miner and 256 MB of exfiltration;
  - threat intel matches for the attacker IPs and the staging domain.
- **Paging.** A "Security on-call" escalation policy and "Security" service are set up. Critical
  signals page and high ones notify the ops webhook.
- **Intel and rules.** Two intel lists ("Acme threat feed", "Tor exit nodes") and a custom rule.
- **Live traffic** every 30 seconds:
  - shoppers and staff;
  - an SSH brute force and a nuclei scan every hour, so live signals keep arriving.

  About 45 seconds after start, the team triages a few of the new signals.

`pnpm demo` includes the same data (the `siem` pillar of `scripts/demo-pillars.ts`). Running it
again on a seeded database only restarts the live traffic.

## Background jobs

All three run on the leader only.

| Loop | Every | Does |
| --- | --- | --- |
| `siem-rules` | 30 s (first run after 5 s) | Evaluates every enabled rule (see [Evaluation](#evaluation)) |
| `siem-audit-forwarder` | 15 s (first run after 2 s) | Copies new audit log entries into logs |
| `siem-retention` | 1 h (first run after 5 min) | Deletes signals last seen more than `signalRetentionDays` ago (default 90), with their events and entities |

## Limits

| What | Limit |
| --- | --- |
| Logs one rule scans per evaluation window | 20,000 (in pages of 5,000). A rule that hits the cap records a warning and evaluates what it read |
| Groups per rule per slice | 200 |
| Rule time budget per run | 20 s (backtests 25 s) |
| Evaluation slice | 15 minutes. New rules start 1 hour back; rules more than 6 hours behind skip ahead |
| Backtest and preview range | 7 days |
| Entities per signal | 20 |
| Indicators per intel list | 100,000; a CSV import reads up to 50,000 lines |
| Audit forwarder | 500 entries per batch, 10 batches per run; the first run starts 7 days back |
| Signal list page | 200 |

## Known limitations

- **No GeoIP database.** Travel and country rules use the country the logs carry (Okta's
  `client.geographicalContext`, or `@network.client.geoip.country.iso_code` set by a pipeline) and
  a built-in table of country centroids. Travel inside one country is not detected. AWS rules
  that need a country (`aws-login-new-country`) need a pipeline that adds it to CloudTrail logs.
- **Signals refresh by polling** (every 30 seconds in the UI), not by streaming.
- **One process evaluates.** Rules run on the leader. Very large log volumes per rule are capped
  per window (see [Limits](#limits)) rather than distributed.
- **IPv4-mapped IPv6 addresses** (`::ffff:203.0.113.7`) do not match IPv4 indicators.
- **Opsvorn's sign-ins are not in the audit log yet**, so `opsvorn-login-brute-force` only fires when
  `auth.login_failed` entries (with `meta.ip`) are recorded.
- **Suppressions do not count** how many logs they dropped.
- **Anomaly rules** need a few hours of history before they fire (a quarter of `baselineHours`).
