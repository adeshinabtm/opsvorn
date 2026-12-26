import { ArrowRight, BookOpen, PlaneLanding } from 'lucide-react';
import { Link } from 'react-router';
import { PageHeader } from '../../components/data';
import { ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';

const STEPS = [
  {
    title: 'Bring your on-call setup',
    description: 'Rotations, coverage windows, overrides, escalation policies and services. Match people to their Opsvorn accounts and see who would be on call before anything is saved.',
    admin: 'An admin can import on-call settings.',
    links: [
      { to: '/schedules/import?from=pagerduty', label: 'PagerDuty', description: 'Schedules, overrides, escalation policies and services from REST API exports.' },
      { to: '/schedules/import?from=opsgenie', label: 'Opsgenie', description: 'Schedules with rotations, escalations and overrides.' },
      { to: '/schedules/import?from=datadog', label: 'Datadog On-Call', description: 'Schedules with layers and members, policies and overrides.' },
      { to: '/schedules/import?from=portable', label: 'Another tool', description: 'Fill in a short JSON template with people, schedules and policies.' },
    ],
  },
  {
    title: 'Convert your dashboards and monitors',
    description: 'Queries are translated and listed for review. Anything that has no equivalent is called out, and nothing changes until you apply it.',
    links: [
      { to: '/config-as-code?tab=import&from=grafana', label: 'Grafana', description: 'Dashboards and alert rules that use Prometheus or Loki.' },
      { to: '/config-as-code?tab=import&from=prometheus', label: 'Prometheus', description: 'Alerting rules, with recording rules written out where they are used.' },
      { to: '/config-as-code?tab=import&from=datadog', label: 'Datadog', description: 'Dashboards, monitors and synthetic tests, with notification handles mapped to your channels.' },
      { to: '/config-as-code?tab=import&from=dynatrace', label: 'Dynatrace', description: 'Metric events, anomaly detectors, dashboards and synthetic monitors, with metric selectors and DQL translated.' },
      { to: '/config-as-code?tab=import&from=newrelic', label: 'New Relic', description: 'Alert conditions, dashboards and synthetic monitors, with NRQL and scripted tests translated.' },
      { to: '/config-as-code?tab=import&from=splunk', label: 'Splunk', description: 'Alerts and dashboards. Searches are translated, with their macros and event types.' },
      { to: '/config-as-code?tab=import&from=uptime-kuma', label: 'Uptime Kuma', description: 'Monitors, notifications, maintenance windows, status pages and tags from a backup file.' },
    ],
  },
  {
    title: 'Point your alerts at Opsvorn',
    description: 'Tools that page you today can keep the payload they already send. Move one service at a time and compare before you switch the old tool off.',
    links: [
      { to: '/integrations/pagerduty', label: 'Tools that send PagerDuty events', description: 'Keep the payload. Change the URL and use an Opsvorn integration key as the routing key.' },
      { to: '/services', label: 'Alertmanager, Grafana and cloud alarms', description: 'Open a service and create an integration key for each alert source.' },
    ],
  },
] satisfies Array<{ title: string; description: string; admin?: string; links: Array<{ to: string; label: string; description: string }> }>;

export default function MigratePage() {
  useDocumentTitle('Migrate to Opsvorn');
  const admin = useCan('admin');
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        title="Migrate to Opsvorn"
        icon={<PlaneLanding />}
        description="Bring what you already have. Every import shows you the result first, and your current tool keeps running until you switch over."
        actions={
          <ButtonLink to="/docs/switching" target="_blank" icon={<BookOpen />}>
            Migration guide
          </ButtonLink>
        }
      />
      <ol className="space-y-8">
        {STEPS.map((step, i) => (
          <li key={step.title} className="grid gap-4 sm:grid-cols-[2rem_minmax(0,1fr)]">
            <span aria-hidden className="tabular flex size-8 items-center justify-center rounded-full border border-zinc-800 bg-zinc-900 text-sm font-semibold text-zinc-300">
              {i + 1}
            </span>
            <div>
              <h2 className="text-[15px] leading-8 font-semibold text-zinc-100">{step.title}</h2>
              <p className="max-w-2xl text-[13px] leading-relaxed text-zinc-400">{step.description}</p>
              {'admin' in step && !admin ? (
                <p className="mt-3 text-[13px] text-zinc-500">{step.admin}</p>
              ) : (
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  {step.links.map((l) => (
                    <Link key={l.to} to={l.to} className="focus-ring rounded-xl border border-zinc-800 bg-zinc-900 p-4 transition-colors hover:border-accent-500/50">
                      <span className="flex items-center justify-between gap-2 text-sm font-medium text-accent-300">
                        {l.label}
                        <ArrowRight className="size-4 shrink-0" />
                      </span>
                      <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-400">{l.description}</p>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
