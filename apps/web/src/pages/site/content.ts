import { Activity, BellRing, Braces, CalendarClock, Cpu, FileUp, Globe, LayoutDashboard, Mail, RadioTower, ShieldCheck, Target } from 'lucide-react';

export const navigation = [
  ['Solutions', '/solutions'],
  ['Pricing', '/pricing'],
  ['About', '/about'],
  ['Blog', '/blog'],
  ['Docs', '/docs'],
] as const;

export const guides = [
  {
    slug: 'agent', icon: Cpu, href: '/agent', title: 'Opsvorn Agent',
    summary: 'Collect host metrics, selected log files, application traces and events from AWS, Azure, Google Cloud or another environment.',
    heading: 'Connect your first cloud host',
    steps: [
      ['Choose the right source', 'Sign in to your organization and open Opsvorn Agent. Choose Azure, AWS, Google Cloud or Other cloud. For managed service data, Data sources → Cloud also offers Azure Monitor and Event Hubs, CloudWatch and CloudTrail, and Google Cloud Monitoring and Logging.'],
      ['Download the agent', 'Download opsvorn-agent.mjs to the host that runs the workload. Use Node.js 20.19 or newer and an unprivileged service account. Create a write-only ingest key in this workspace and mount it in a protected file. Never put a key into source control.'],
      ['Run it next to your app', 'Copy the generated opsvorn.env settings, including the exact workspace URL. Set the service, environment and only the log files you have permission to collect. Start node --env-file=opsvorn.env opsvorn-agent.mjs. The agent collects host metrics and follows new, complete lines in the selected files.'],
      ['Forward traces and events', 'Configure your OpenTelemetry SDK to use OTLP/HTTP on http://127.0.0.1:4318. Supply the service name and cloud resource attributes in the SDK. Post a JSON event with a title to /v1/events on the same local port for a deployment or configuration change.'],
    ],
    verify: 'Check http://127.0.0.1:4318/healthz on the agent host. Look for your host under Reporting hosts, then open Logs, Metrics, Events and APM in the correct organization. Application traces require instrumentation.',
  },
  {
    slug: 'telemetry-monitors', icon: Activity, href: '/monitors/new?type=log', title: 'Telemetry monitors',
    summary: 'Turn a cloud signal into an alert. Use logs, metric thresholds, trace latency or event counts to notify the right people.',
    heading: 'Page the team from a telemetry query',
    steps: [
      ['Choose the signal', 'Open Opsvorn Agent → Explore and alert, or Monitors → Create monitor. Choose Metric, Log, Event or APM. You can also start from a dashboard widget or your current Events search.'],
      ['Define the query', 'Try avg:system.cpu.user{opsvorn_agent:true} by {host}, count the logs matching service:checkout status:error, count events matching kind:deployment alert_type:error, or measure p95 of @duration for checkout spans.'],
      ['Set the condition', 'Preview recent data. Choose an evaluation window, aggregation, threshold and recovery behavior. For a failed deployment, use sum of matching events above 0. Decide how missing data should behave.'],
      ['Choose notification paths', 'Select a service with an escalation policy to page its responders. Select configured notification channels for email, Slack or Microsoft Teams. Save the monitor. Use a test service and consented recipients for a drill.'],
    ],
    verify: 'Send a matching test signal. Check the monitor evaluation, open alert and delivery timeline. Acknowledge to stop paging, then let healthy data replace the failing window and confirm recovery.',
  },
  {
    slug: 'dashboards', icon: LayoutDashboard, href: '/dashboards', title: 'Dashboards',
    summary: 'Put metrics, event counts, trace latency and the latest logs on one shared timeline.',
    heading: 'Build a cloud operations dashboard',
    steps: [
      ['Start with real signals', 'In Opsvorn Agent, choose Create dashboard. Or select Cloud operations on the Dashboards page. It opens a saved dashboard in your current organization.'],
      ['Compare the charts', 'Use a time range that covers the latest agent report. Compare CPU by host, log volume, events by kind and p95 trace duration. Check the error stream for context.'],
      ['Customize a widget', 'Enter edit mode, choose a widget and set its query source. Narrow results to a service or environment and group by host, status or event kind. Save the changes.'],
      ['Act on the data', 'Open the widget menu to explore its source or create a monitor. Set explicit thresholds and destinations before saving the alert rule.'],
    ],
    verify: 'Reload the workspace and reopen the dashboard. Confirm the widgets show data from your organization. Share only with the intended audience.',
  },
  {
    slug: 'uptime', icon: Globe, href: '/monitors', title: 'Uptime monitoring',
    summary: 'Check HTTP responses, content and latency. Choose how many failed checks should trigger a page.',
    heading: 'Create your first HTTP monitor',
    steps: [
      ['Choose a real health check', 'Open Monitors → Create monitor and select HTTP(S). Give it a name your team will recognize, like Checkout API. Enter a read-only URL you control, such as https://your-service.example/health.'],
      ['Define a passing response', 'Choose GET and set Accepted status codes to 200 if the endpoint must return exactly 200. If the body matters, add a keyword or an assertion. Click Test now and review the result before saving.'],
      ['Set the schedule', 'Choose Check every and Timeout. For example, check every 60 seconds and require two consecutive failures before going down. Set Successes before up to the number of passing checks you want before recovery.'],
      ['Route the alert', 'Under Alerting, choose a service with an escalation policy. A monitor without a service can notify its selected channels, but does not page an on-call schedule. Select Create monitor.'],
    ],
    verify: 'Open the monitor and check the latest status, response time and history. Use Run now to request a new check. Test an outage only on an isolated endpoint with test contacts.',
  },
  {
    slug: 'api-journeys', icon: Braces, href: '/synthetics', title: 'API journeys',
    summary: 'Test a sequence like sign-in, cart and checkout. Inspect the failed step and route the alert to a triage case.',
    heading: 'Test a multi-step API journey',
    steps: [
      ['Create an API test', 'Open Synthetics → New test and choose an API test. Use a dedicated test account and a staging environment. Do not place real orders or make real payments.'],
      ['Pass data between requests', 'Start with a request that returns a cart ID. Assert that the status is 200 and extract the JSON path $.id into a variable named cartId. Use a secret variable for any credential.'],
      ['Check the next step', 'Add a request for /carts/{{cartId}} on the same test service. Assert that the cart exists and contains the expected result. Set the service, frequency and failure threshold, then save.'],
      ['Route a failure to a case', 'In Cases, open the project’s automation rules. Add a rule triggered by an alert and filter it to the service used by this test. Choose the labels and triage instructions the new case should receive.'],
    ],
    verify: 'Run now shows the result of each step without paging. To test the full response, let a scheduled run fail in staging. Check the linked case and confirm that recovery resolves the alert. The case stays available for follow-up.',
  },
  {
    slug: 'tls', icon: ShieldCheck, href: '/certificates', title: 'TLS certificates',
    summary: 'See which certificates are expiring, get an early warning and confirm that the renewed certificate is being served.',
    heading: 'Track expiry and verify a certificate renewal',
    steps: [
      ['Add a hostname', 'Open Certificates → Add endpoint. Enter the hostname your customers use. For a website, select HTTPS and confirm the port, normally 443.'],
      ['Check the identity', 'Leave the SNI name unset to use the hostname. If you are checking a particular load balancer node, use Connect to for its address and keep the public hostname as the expected identity.'],
      ['Assign an owner', 'Choose the service responsible for renewal. Review the expiry thresholds in certificate settings and make sure that service has an escalation policy.'],
      ['Inspect the scan', 'Enable Scan right away. Open the result to review the chain, issuer, hostname match and expiry. A reachability failure is different from an expired certificate.'],
    ],
    verify: 'After your team renews the certificate, rescan the endpoint. Compare its serial number and expiry date with the previous scan. A valid replacement beyond the warning window clears the expiry alert.',
  },
  {
    slug: 'on-call', icon: CalendarClock, href: '/schedules', title: 'On-call schedules',
    summary: 'Plan rotations, cover a shift with an override and page the backup if the first responder doesn’t acknowledge.',
    heading: 'Set up primary and backup paging',
    steps: [
      ['Set up each responder', 'From the user menu, open Contact methods → Add. Choose a destination and test it. Verify new phone numbers and email destinations when prompted. Add a notification rule for the way you want to be paged.'],
      ['Build a rotation', 'Open On-call schedules → New schedule. Choose a time zone, rotation, start time and participants in handoff order. Create the schedule and check who is on call now. Use Add override to cover a specific time range without changing the rotation.'],
      ['Add the backup', 'In Escalation policies → New policy, select the primary schedule for step one. Set a delay, such as five minutes. Choose Add escalation step and select a different responder or backup schedule for step two. Save the policy.'],
      ['Connect a service', 'Open Services → New service and assign the policy. Select that service under Alerting on the monitor. Personal phone paging needs Twilio and reachable HTTPS callbacks. Shared channels can use other providers.'],
    ],
    verify: 'Use test contacts for a drill. Acknowledge the first alert and confirm the backup stays quiet. Leave a second alert unacknowledged and check its timeline for a single escalation. On a configured voice call, 4 acknowledges and 8 escalates.',
  },
  {
    slug: 'incidents', icon: RadioTower, href: '/incidents', title: 'Incidents & status pages',
    summary: 'Declare an incident from an alert. Keep notes internal and publish selected updates for customers as you work.',
    heading: 'Publish an incident and communicate recovery',
    steps: [
      ['Prepare the status page', 'In Status pages → New status page, choose a title and slug. Add a component and link its monitors. Review Appearance and Access and domain before creating the page. A public page is visible without a login.'],
      ['Take ownership', 'Open the alert and choose Acknowledge to stop escalation. Select Declare incident, set the severity and commander, and describe the impact. Acknowledging the alert does not resolve the incident.'],
      ['Publish only what customers need', 'Expand Status page in the declaration. Select Publish on, choose the affected components and impact, and write a public title and first update. Keep internal details in timeline notes.'],
      ['Share progress', 'Select Post update and use Monitoring when the fix is in place. Verify the recovery, choose Resolve, and write a final customer-facing message. Review the message before selecting Resolve incident.'],
    ],
    verify: 'Open /status/your-slug on the workspace in a signed-out browser. Check that the incident is in history, updates are visible, and the component is operational once its monitors recover.',
  },
  {
    slug: 'slos', icon: Target, href: '/slos', title: 'Service level objectives',
    summary: 'Track how much error budget is left. Page the team when both short and long windows show a sustained burn.',
    heading: 'Set an availability objective and burn alert',
    steps: [
      ['Pick the service outcome', 'Open SLOs → New SLO. For an availability objective, use monitor checks and select the monitors that represent the customer experience.'],
      ['Choose the time window', 'Set the target and window. For example, a 99.9% target over 28 rolling days allows one failed check per thousand valid checks. Choose a target your team can act on.'],
      ['Configure a burn policy', 'Choose Burn rate and set a long and a short window. For example, a threshold of 14.4 over one hour and five minutes requires both windows to cross the threshold. Select the page action and the responsible service.'],
      ['Review alert ownership', 'Save and review the budget and burn charts. Decide whether an individual monitor should page independently or whether the objective should be the only paging signal for this problem.'],
    ],
    verify: 'Review the SLO timeline. A sustained breach keeps its alert open instead of creating a new one on every evaluation. A lack of valid checks is not proof of 100% availability.',
  },
  {
    slug: 'on-call-import', icon: FileUp, href: '/schedules/import', title: 'On-call migration',
    summary: 'Move rotations, overrides and escalation policies from PagerDuty, Datadog, Opsgenie or a portable JSON export.',
    heading: 'Import an existing on-call setup',
    steps: [
      ['Prepare the workspace', 'Sign in as an administrator. Invite your responders first. Export JSON from your current tool. Exclude credentials and contact details. Source files stay in the browser and the import does not change your old provider.'],
      ['Choose the export', 'Open On-call schedules → Import on-call setup. For PagerDuty select schedule details, users, overrides, escalation policies and services together. For Datadog include layers, members, users, steps and targets in the On-Call responses. For Opsgenie include rotations and escalation rules. Select multiple files at once or paste an array.'],
      ['Adapt a different provider', 'Choose Other / portable JSON → Load example. Replace the sample schedules, policies and services with your own. Use exact names to link them. Shift starts need a UTC offset. Each step’s delay is the wait after paging its targets.'],
      ['Match people and review coverage', 'Choose Match responders. Check the email matches and select a workspace member for each unmatched name or ID. Choose Preview import. Check the time zone, order of handoffs, coverage gaps over the next seven days, overrides, backup delays and repeats. Fix unsupported settings before proceeding.'],
      ['Import without switching traffic', 'Choose Import setup. Opsvorn creates new resources together and rejects conflicting names. Existing monitors, account permissions, phone numbers and notification channels do not change. Handoff reports and coverage alerts start off.'],
    ],
    verify: 'Compare current and upcoming shifts with the source. Test a page and a missed acknowledgment with consenting test recipients before moving monitors and retiring the old schedule.',
  },
  {
    slug: 'notifications', icon: Mail, href: '/channels', title: 'SMS & email',
    summary: 'Reach a shared destination or configure personal alerts. Reserve calls for incidents that need an immediate response.',
    heading: 'Send notifications by SMS and email',
    steps: [
      ['Choose a destination', 'Use Channels for a team mailbox or a shared SMS destination. Use Contact methods and Notification rules in your profile when an on-call rotation should decide who receives the page.'],
      ['Set up email', 'An administrator can set the SMTP host, port, sender and credentials under Settings → General → Email (SMTP). For a shared channel, you can also choose Resend or another email provider. Verify your sender with that provider.'],
      ['Set up SMS', 'For outbound team messages, choose an SMS provider such as Telnyx. Use international numbers with a country code. Confirm recipient consent, sender registration, supported destinations and carrier costs first. For personal SMS replies or voice keypad actions, configure Twilio under Settings → General and use your workspace’s HTTPS callbacks.'],
      ['Add the recipient', 'Save the channel and choose it on the monitor or escalation step. For personal pages, add the contact method, verify the destination when prompted, and choose when it should receive a notification.'],
    ],
    verify: 'Use Test with an approved test destination. Confirm receipt on the actual device or mailbox, then check the alert timeline during a drill. Provider acceptance alone does not mean a person acknowledged the incident.',
  },
  {
    slug: 'cve-notices', icon: BellRing, href: '/app-security/settings#cve-notices', title: 'CVE notices',
    summary: 'Follow recently published CVE identifiers in the workspace advisory catalog and notify your team by email, SMS or chat.',
    heading: 'Subscribe to published CVE notices',
    steps: [
      ['Check the advisory source', 'In App & API security → Settings, check the OSV catalog and its last sync. Offline workspaces use imported advisories. Notices cover only catalog records with a publication date in the last seven days, not every CVE worldwide.'],
      ['Choose what matters', 'Open CVE notices as an administrator. Select a minimum severity. Add terms such as a product name or a CVE ID, pressing Enter after each. A match on any term qualifies. An empty list includes every notice at the selected severity.'],
      ['Preview the results', 'Choose Preview CVE notices. The preview shows recent matches, including previously sent IDs, without sending a message. Withdrawn advisories are excluded. A bulletin is not a finding about your systems.'],
      ['Choose delivery', 'Select enabled notification channels, switch on Notify my team about new CVEs and save settings. The first check includes the current seven-day window. Opsvorn checks every 15 minutes and groups up to five new IDs per destination per check. SMS charges may apply.'],
    ],
    verify: 'Check the receiving channel and follow the advisory link. Repeated aliases do not create extra messages to the same channel. Turn off notices and save to stop future delivery.',
  },
];

export const posts = [
  {
    slug: 'a-page-is-not-an-acknowledgment', topic: 'On-call', guide: 'on-call',
    title: 'A delivered page is not an acknowledgment',
    summary: 'A phone can ring in an empty room. Two short drills show whether a human will actually take ownership.',
    sections: [
      ['Start with the handoff', 'Imagine a checkout outage at 14:05. The primary responder has swapped shifts, and the backup is in a meeting. The notification provider accepts the first page. At this point the system knows a message went out. It still does not know who is fixing checkout.'],
      ['Run the quiet drill', 'Use an isolated monitor and test recipients. Put a temporary replacement on the schedule and trigger one alert. Have the replacement acknowledge it. Wait through the first escalation delay and check the timeline. The backup should receive no page. This tests the override and the stop condition together.'],
      ['Then let a page go unanswered', 'Recover the endpoint and trigger a fresh outage. This time, leave the page alone. The backup should be notified when the step expires. A delivery failure may also try another contact method for the first engineer. That fallback is separate from handing ownership to another person.'],
      ['Measure the right thing', 'Record three times: when the check failed, when the first page was delivered and when someone acknowledged it. The gap between the last two is the part that a “sent” badge cannot explain.'],
    ],
  },
  {
    slug: 'test-the-checkout-not-just-the-homepage', topic: 'Synthetics', guide: 'api-journeys',
    title: 'Your homepage is up. Can customers check out?',
    summary: 'A two-step API test can catch a broken cart even when the public homepage returns 200.',
    sections: [
      ['One green check can hide a failure', 'A storefront can serve cached pages while the service behind the cart is unavailable. The homepage monitor is telling the truth about one URL. It just answers a different question from the one a shopper is asking.'],
      ['Carry a real value into the next step', 'In a test environment, create a disposable cart, check the response and save the returned ID. Fetch that same cart and verify a known item. Reusing the ID tests the connection between the two operations, not just two unrelated responses.'],
      ['Make the failure useful', 'Name the steps “Create cart” and “Read cart”. When the second step fails, the responder can see which operation broke. Connect the scheduled test to the service that owns the cart and use a case rule for the follow-up work.'],
      ['Keep the drill safe', 'Never charge a card in this test. Use a sandbox, isolate test data and keep credentials in secret variables. After a fix, confirm a scheduled run passes and the alert closes, then review the linked case for any work still outstanding.'],
    ],
  },
  {
    slug: 'the-last-mile-of-certificate-renewal', topic: 'Reliability', guide: 'tls',
    title: 'The last mile of certificate renewal',
    summary: 'A new certificate in storage is not enough. Check what each customer-facing endpoint actually serves.',
    sections: [
      ['Issuance and deployment are different events', 'A renewal job can finish successfully while a reverse proxy continues to serve yesterday’s certificate. If the old certificate is still valid, the website may look fine right up to the expiry date.'],
      ['Look through the customer’s connection', 'Scan the public hostname with the protocol and port customers use. Compare the expiry, issuer and serial number with the certificate you expected to deploy. If several nodes terminate TLS, check each address while keeping the hostname constant.'],
      ['Close the loop', 'Assign an owner before the first warning arrives. After the rollout, rescan and confirm that the expiry alert has cleared and the chain is trusted. Record which endpoints changed. That record is more useful during the next renewal than a screenshot of a successful job.'],
    ],
  },
];

export const pageTitles: Record<string, string> = {
  '/': 'Cloud monitoring and incident response',
  '/welcome': 'Cloud monitoring and incident response',
  '/login': 'Log in to your workspace',
  '/signup': 'Create your organization',
  ...Object.fromEntries(navigation.map(([title, path]) => [path, title])),
  ...Object.fromEntries(guides.map((guide) => [`/docs/${guide.slug}`, guide.heading])),
  ...Object.fromEntries(posts.map((post) => [`/blog/${post.slug}`, post.title])),
};
