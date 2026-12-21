import { clsx } from 'clsx';
import { Bot, CalendarClock, LayoutTemplate } from 'lucide-react';
import { useMemo, useState } from 'react';
import { needsBrowser, stepTitle, walkSteps, type RpaTemplate, type StepVisit } from '@shared/rpa';
import { EmptyState, PageHeader, QueryState } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useRpaTemplates } from './api';
import { NewBotModal, TEMPLATE_ICONS } from './Bots';
import { stepIcon, stepSummary } from './designer/meta';
import { RpaNav } from './parts';

export default function Templates() {
  useDocumentTitle('RPA templates');
  const templates = useRpaTemplates();
  const canEdit = useCan('responder');
  const [category, setCategory] = useState('all');
  const [using, setUsing] = useState<string | null>(null);
  const categories = useMemo(() => [...new Set((templates.data ?? []).map((t) => t.category))].sort(), [templates.data]);
  return (
    <div>
      <PageHeader
        icon={<LayoutTemplate />}
        title="Templates"
        description="Working bots for common jobs. Start from one, point it at your own systems in the designer, test it and publish."
      />
      <RpaNav />
      <QueryState query={templates}>
        {(list) => {
          const shown = category === 'all' ? list : list.filter((t) => t.category === category);
          return list.length === 0 ? (
            <Card>
              <EmptyState icon={<LayoutTemplate />} title="No templates" />
            </Card>
          ) : (
            <>
              <SegmentedControl
                className="mb-4"
                value={category}
                onChange={setCategory}
                options={[{ value: 'all', label: 'All', count: list.length }, ...categories.map((c) => ({ value: c, label: c, count: list.filter((t) => t.category === c).length }))]}
              />
              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                {shown.map((t) => (
                  <TemplateTile key={t.id} template={t} onUse={canEdit ? () => setUsing(t.id) : undefined} />
                ))}
              </div>
            </>
          );
        }}
      </QueryState>
      {using && <NewBotModal open onClose={() => setUsing(null)} templateId={using} />}
    </div>
  );
}

function TemplateTile({ template, onUse }: { template: RpaTemplate; onUse?: () => void }) {
  const visits: StepVisit[] = [];
  walkSteps(template.definition.steps, (v) => {
    if (!v.step.disabled && !v.parents.some((p) => p.disabled)) visits.push(v);
  });
  const shown = visits.slice(0, 5);
  const api = !needsBrowser(template.definition);
  const inputs = template.definition.inputs ?? [];
  return (
    <Card className="flex flex-col p-4">
      <div className="flex items-start gap-3">
        <span className={clsx('flex size-9 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset [&_svg]:size-4', api ? 'bg-violet-500/10 text-violet-300 ring-violet-500/25' : 'bg-sky-500/10 text-sky-300 ring-sky-500/25')}>
          {TEMPLATE_ICONS[template.icon] ?? <Bot />}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-zinc-100">{template.name}</h3>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge tone="neutral">{template.category}</Badge>
            <Badge tone={api ? 'violet' : 'sky'}>{api ? 'API only' : 'Browser'}</Badge>
            {template.schedule && (
              <Badge tone="slate" icon={<CalendarClock />}>
                Schedule included
              </Badge>
            )}
          </div>
        </div>
      </div>
      <p className="mt-3 text-[13px] leading-relaxed text-zinc-400">{template.description}</p>
      <ol className="mt-3 flex flex-col gap-1 rounded-lg border border-zinc-800/80 bg-zinc-950/40 p-2.5">
        {shown.map(({ step: s, depth }) => {
          const Icon = stepIcon(s.type);
          const summary = stepSummary(s);
          return (
            <li key={s.id} className="flex min-w-0 items-center gap-2 text-xs" style={depth ? { paddingLeft: `${Math.min(depth, 3) * 1.25}rem` } : undefined}>
              <Icon className="size-3.5 shrink-0 text-zinc-500" />
              <span className="shrink-0 text-zinc-200">{stepTitle(s)}</span>
              {summary && <span className="truncate font-mono text-[11px] text-zinc-500">{summary}</span>}
            </li>
          );
        })}
        {visits.length > shown.length && (
          <li className="pl-5.5 text-[11px] text-zinc-500">
            {visits.length - shown.length} more {visits.length - shown.length === 1 ? 'step' : 'steps'}
          </li>
        )}
      </ol>
      <div className="mt-auto flex items-center justify-between gap-3 pt-4">
        <span className="min-w-0 truncate text-xs text-zinc-500">{inputs.length ? `Inputs: ${inputs.map((i) => i.name).join(', ')}` : 'No inputs'}</span>
        {onUse && (
          <Button size="sm" variant="primary" onClick={onUse}>
            Use template
          </Button>
        )}
      </div>
    </Card>
  );
}
