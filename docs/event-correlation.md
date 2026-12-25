# Event correlation

One failure rarely raises one alert. When a database runs out of connections, the database alert is
followed by alerts from every service that needs it, and every team is woken up. Event correlation puts
the alerts of one problem into one group, pages once for all of them and shows where it probably
started.

Open **Event correlation** in the sidebar. It has three tabs: the **groups**, the **rules** that make
them, and the **patterns** found in your alert history.

## Rules

A new alert is compared with the alerts that are still open. Rules are checked from top to bottom, after
the [routing rules](paging.md#routing-rules) have run; the first rule that finds a related alert
decides.

| Two alerts belong together when they… | Example |
| --- | --- |
| **share a value** in up to 5 fields: a tag of the monitor or the event (`tag:cluster`), `source`, `service`, `monitor.type`, `summary` or a value of the payload (`meta.<path>`) | Everything in the same Kubernetes cluster |
| **depend on each other**: their services call each other, directly or through other services | The database, and the services that use it |
| **usually fire together**: both are on a fixed list, picked by hand or taken from a pattern | Two alerts for the same nightly job |
| **arrive close together** | A regional outage, when the conditions limit the rule to one provider |

Each rule also has:

- **Conditions** that an alert must meet, the same ones [routing rules](paging.md#conditions) use.
- **A time window** of 1 to 240 minutes. An alert joins a group when it arrives at most this long after
  the latest alert of the group. A group takes new alerts for a day at most.
- **Who is paged:**

  | Choice | What happens |
  | --- | --- |
  | Page once | The first alert pages its on-call. The others join it silently |
  | Page once per service | Each affected service is paged for its first alert, so every team hears about it once |
  | Page as usual | Nothing changes for paging. The group shows that the alerts belong together |

While you edit a rule, **What this rule would have done** replays the alerts of the last 14 days: how
many pages it would have saved, and the largest groups.

Alerts raised on purpose always page by themselves: incidents, alerts sent by hand or by phone, drills
and paging tests.

### Where dependencies come from

Opsvorn reads the calls between services from the [traces](telemetry/apm.md) of the last day and the
**depends on** and **API** relations in the [software catalog](telemetry/catalog.md). An alert belongs to a
service of that map when it has a `service:<name>` tag, when its on-call service is linked to the name in
the catalog, or when both have the same name.

### Nobody is forgotten

An alert that joined silently still has its own page, and it starts paging when it has to:

- The first alert **recovers by itself** and others are still open: after five minutes the next one
  pages its own on-call, unless it recovers too.
- The first alert's escalation policy **runs out of people** and nobody answered: the other teams are
  paged.
- Somebody **removes the alert from the group**: it pages like a new alert.

Acknowledging or resolving the first alert **by hand** does the same to the alerts that joined it.

An alert only pages for others when it can reach somebody: its service needs an escalation policy, and it
must not be suppressed or resolved.

## Groups

A group's page shows its alerts in the order they arrived, why each one belongs to the group, and:

- **Where it probably started:** the alert of the service that the others depend on, then one whose
  service changed shortly before, then the first one. The reasons are listed.
- **Changes shortly before:** deployments, feature flags and other [events](telemetry/events.md) of these
  services in the two hours before the group started.
- **How the services depend on each other.**

Responders can acknowledge or resolve the whole group, and remove an alert that doesn't belong. Each
alert's own page links to its group.

A group closes when all its alerts are resolved.

## Patterns

Once a day, Opsvorn looks through the alerts of the last 30 days for ones that keep firing within ten
minutes of each other. A pattern shows how often that happened, which alert usually came first and how
many pages a rule would have saved. **Page once for these** turns it into a rule; **Dismiss** hides it,
and similar patterns, for a year. Nothing is grouped until you create a rule.

This is counting, not a language model, and no data leaves your server.

## Grouping within one service

[Grouping](paging.md#grouping) is a setting of each on-call service and only looks at that service's own
alerts. It runs first. An alert that it grouped stays silent under that alert and joins the same
correlation group.

## API

All routes are under `/api/v1`. Reading needs the viewer role, acting on groups the responder role,
changing rules and patterns the admin role.

| Route | |
| --- | --- |
| `GET /correlations/overview?days=30` | Counts of alerts, groups, rules and new patterns |
| `GET /correlations/groups?status=open&limit=&offset=` | `status` is `open`, `resolved` or `all` |
| `GET /correlations/groups/:id` | The group with alerts, origin, dependencies and changes |
| `GET /correlations/alerts/:id` | The group an alert is in |
| `POST /correlations/groups/:id/ack`, `/resolve` | For all open alerts of the group |
| `DELETE /correlations/groups/:id/alerts/:alertId` | Take an alert out of the group |
| `GET /correlations/rules`, `POST /correlations/rules` | List and create |
| `PUT /correlations/rules/:id`, `DELETE /correlations/rules/:id` | Change and delete |
| `POST /correlations/rules/reorder` | `{ids}` in the new order |
| `POST /correlations/preview` | What a rule would have done in the last 14 days |
| `GET /correlations/fields` | Fields and tags that recent alerts have |
| `GET /correlations/suggestions?status=new` | Patterns: `new`, `accepted` or `dismissed` |
| `POST /correlations/suggestions/:id/accept`, `/dismiss`, `/restore` | Turn a pattern into a rule, hide it, show it again |
| `POST /correlations/learn` | Look for patterns now |

```bash
# Page once when services that depend on each other fail within ten minutes
curl -X POST "$OPSVORN/api/v1/correlations/rules" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "name": "Services that depend on each other", "link": "dependencies", "windowMinutes": 10, "paging": "first",
  "conditions": [{ "field": "meta.env", "op": "equals", "value": "production" }]
}'
```

## Limits

100 rules, 20 conditions per rule, 20 alerts on a fixed list. A new alert is compared with the 500 most
recent alerts of the last day that are still open.
