import { ArrowRight } from 'lucide-react';
import type { ReactNode } from 'react';
import type { KumaImportSummary as Summary } from '@shared/kuma';
import { MONITOR_TYPE_META, MonitorTypeIcon } from '../../components/status';
import { Badge, type BadgeTone } from '../../components/ui';

const CHANNEL_ACTIONS: Record<Summary['channels'][number]['action'], { tone: BadgeTone; label: string }> = {
  link: { tone: 'sky', label: 'Link' },
  create: { tone: 'emerald', label: 'Create' },
  skip: { tone: 'amber', label: 'Skip' },
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{title}</h3>
      {children}
    </section>
  );
}

/** Preview of how an Uptime Kuma backup maps onto Opsvorn monitors and channels. */
export function KumaImportSummary({ summary, updates = [] }: { summary: Summary; updates?: string[] }) {
  const updating = new Set(updates);
  return (
    <div className="flex flex-col gap-3">
      {summary.mapped.length > 0 && (
        <Section title={`Monitors (${summary.mapped.length})`}>
          <ul className="max-h-64 divide-y divide-zinc-800/70 overflow-y-auto pr-1">
            {summary.mapped.map((m) => (
              <li key={m.name} className="flex flex-col gap-0.5 py-1.5">
                <div className="flex items-center gap-2">
                  <MonitorTypeIcon type={m.to} className="size-3.5 text-zinc-400" />
                  <span className="min-w-0 truncate font-medium text-zinc-200">{m.name}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-1 font-mono text-[11px] text-zinc-500">
                    {m.from}
                    <ArrowRight className="size-3" aria-label="becomes" />
                    <span className="text-zinc-300">{MONITOR_TYPE_META[m.to]?.label ?? m.to}</span>
                  </span>
                  <Badge tone={updating.has(m.name) ? 'sky' : 'emerald'}>{updating.has(m.name) ? 'Update' : 'Create'}</Badge>
                </div>
                {m.notes.length > 0 && (
                  <ul className="flex flex-col gap-0.5 pl-5.5 text-zinc-500">
                    {m.notes.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {summary.channels.length > 0 && (
        <Section title={`Notifications (${summary.channels.length})`}>
          <ul className="flex flex-col gap-1">
            {summary.channels.map((c) => (
              <li key={c.name} className="flex items-start gap-2">
                <Badge tone={CHANNEL_ACTIONS[c.action].tone}>{CHANNEL_ACTIONS[c.action].label}</Badge>
                <span className="min-w-0">
                  <span className="font-medium text-zinc-200">{c.name}</span> <span className="font-mono text-[11px] text-zinc-500">{c.from}</span>
                  <span className="text-zinc-400">
                    {c.action === 'link' && ` → existing channel “${c.to}”`}
                    {c.action === 'create' && ` → new ${c.to} channel`}
                    {c.action === 'skip' && `: ${c.reason}`}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {summary.skipped.length > 0 && (
        <Section title={`Not imported (${summary.skipped.length})`}>
          <ul className="flex flex-col gap-1">
            {summary.skipped.map((s, i) => (
              <li key={`${s.name}-${i}`} className="text-zinc-400">
                <span className="font-medium text-zinc-300">{s.name}</span>
                {s.from && <span className="font-mono text-[11px] text-zinc-500"> {s.from}</span>}: {s.reason}
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
