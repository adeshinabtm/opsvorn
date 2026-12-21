import type { AppTemplateInfo } from '@shared/appbuilder';
import { Blocks, Database, LayoutTemplate, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useHasPermission } from '../auth/api';
import { useApps, useProviders, useTemplates } from './api';
import { AppBuilderNav, AppTile } from './common';
import { NewAppModal } from './meta';

export default function TemplatesPage() {
  useDocumentTitle('App templates');
  const canBuild = useHasPermission('apps.write');
  const templates = useTemplates();
  const providers = useProviders();
  const apps = useApps();
  const [category, setCategory] = useState('all');
  const [picked, setPicked] = useState<AppTemplateInfo | null>(null);
  const [blank, setBlank] = useState(false);
  const labels = useMemo(() => new Map((providers.data ?? []).map((p) => [p.id, p.label])), [providers.data]);
  const folders = useMemo(() => [...new Set((apps.data ?? []).map((a) => a.folder).filter(Boolean))].sort(), [apps.data]);
  const categories = useMemo(() => [...new Set((templates.data ?? []).map((t) => t.category))].sort(), [templates.data]);
  const used = useMemo(() => {
    const n = new Map<string, number>();
    for (const a of apps.data ?? []) if (a.templateId) n.set(a.templateId, (n.get(a.templateId) ?? 0) + 1);
    return n;
  }, [apps.data]);
  const shown = (templates.data ?? []).filter((t) => category === 'all' || t.category === category);

  return (
    <>
      <PageHeader
        title="Templates"
        description="Ready-made tools for common on-call jobs. Each one becomes your own app: change anything, then publish it to your team."
        back={{ to: '/app-builder', label: 'Apps' }}
        actions={canBuild && (
          <Button icon={<Plus />} onClick={() => setBlank(true)}>
            Blank app
          </Button>
        )}
      />
      <AppBuilderNav />
      {categories.length > 1 && (
        <SegmentedControl
          className="mb-4"
          value={category}
          onChange={setCategory}
          options={[{ value: 'all', label: 'All' }, ...categories.map((c) => ({ value: c, label: c }))]}
        />
      )}
      {templates.isLoading ? (
        <LoadingState />
      ) : templates.error ? (
        <ErrorState error={templates.error} onRetry={() => void templates.refetch()} />
      ) : !shown.length ? (
        <EmptyState icon={<LayoutTemplate />} title="No templates" />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {shown.map((t) => (
            <Card key={t.id} className="flex flex-col gap-3 p-4">
              <div className="flex items-start gap-3">
                <AppTile name={t.icon} size="lg" />
                <div className="min-w-0 flex-1">
                  <h3 className="truncate text-sm font-semibold text-zinc-100">{t.name}</h3>
                  <div className="mt-1 flex items-center gap-1.5">
                    <Badge tone="slate">{t.category}</Badge>
                    {!!used.get(t.id) && <span className="text-[11px] text-zinc-500">used by {pluralize(used.get(t.id)!, 'app')}</span>}
                  </div>
                </div>
              </div>
              <p className="flex-1 text-xs leading-relaxed text-zinc-400">{t.description}</p>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                <span className="flex items-center gap-1">
                  <Blocks className="size-3" />
                  {pluralize(t.components, 'component')}
                </span>
                <span className="flex items-center gap-1">
                  <Database className="size-3" />
                  {pluralize(t.queries, 'query', 'queries')}
                </span>
              </div>
              <div className="flex flex-wrap gap-1">
                {t.providers.map((p) => (
                  <span key={p} className="rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[10px] text-zinc-400" title={p}>
                    {labels.get(p) ?? p}
                  </span>
                ))}
              </div>
              {canBuild && (
                <Button variant="primary" className="self-start" icon={<LayoutTemplate />} onClick={() => setPicked(t)}>
                  Use template
                </Button>
              )}
            </Card>
          ))}
        </div>
      )}
      {picked && <NewAppModal key={picked.id} open onClose={() => setPicked(null)} folders={folders} template={picked} />}
      <NewAppModal open={blank} onClose={() => setBlank(false)} folders={folders} />
    </>
  );
}
