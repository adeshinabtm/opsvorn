import { Braces, CalendarClock, Globe, RadioTower, ShieldCheck, Target } from 'lucide-react';

export const navigation = [
  ['Solutions', '/solutions'],
  ['Pricing', '/pricing'],
  ['About', '/about'],
  ['Blog', '/blog'],
  ['Docs', '/docs'],
] as const;

export const guides = [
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
      ['Connect a service', 'Open Services → New service and assign the policy. Select that service under Alerting on the monitor. For voice or SMS, an administrator must also configure Twilio and reachable HTTPS callbacks.'],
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
  '/': 'Uptime monitoring and incident response',
  '/welcome': 'Uptime monitoring and incident response',
  '/login': 'Log in to your workspace',
  ...Object.fromEntries(navigation.map(([title, path]) => [path, title])),
  ...Object.fromEntries(guides.map((guide) => [`/docs/${guide.slug}`, guide.heading])),
  ...Object.fromEntries(posts.map((post) => [`/blog/${post.slug}`, post.title])),
};
