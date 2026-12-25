import type { SourceSummary } from '@shared/intake';
import { ArrowLeft, ChevronRight, Siren } from 'lucide-react';
import { Suspense } from 'react';
import { Link, Route, Routes, useParams } from 'react-router';
import { LoadingState } from '../../../components/data';
import { Badge, Card } from '../../../components/ui';
import { inkColor } from '../../../lib/colors';
import { useDocumentTitle } from '../../../lib/hooks';
import NotFound from '../../NotFound';
import { useTelemetrySources } from '../api';
import { LiveBadge, SignalBadges } from '../parts';
import { CLOUD_PROVIDERS, cloudProvider, type CloudProvider } from './providers';

/** Routes under /data-sources/cloud. */
export default function CloudSection() {
  return (
    <Routes>
      <Route index element={<ProviderGrid />} />
      <Route path=":provider/*" element={<ProviderPage />} />
    </Routes>
  );
}

const GROUPS: Array<{ id: CloudProvider['group']; title: string; description: string }> = [
  { id: 'cloud', title: 'Cloud providers', description: 'Stream platform metrics and logs and route native alerts to on-call.' },
  { id: 'platform', title: 'Platforms and edge', description: 'Collect request and function logs from hosting platforms and CDNs.' },
];

function ProviderGrid() {
  useDocumentTitle('Cloud · Data sources');
  const sources = useTelemetrySources().data;
  return (
    <div className="flex flex-col gap-6">
      {GROUPS.map((g) => (
        <section key={g.id}>
          <div className="mb-3">
            <h2 className="text-sm font-semibold text-zinc-100">{g.title}</h2>
            <p className="mt-0.5 text-xs text-zinc-500">{g.description}</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {CLOUD_PROVIDERS.filter((p) => p.group === g.id).map((p) => (
              <ProviderCard key={p.id} provider={p} summary={sources?.find((s) => s.source === p.source)} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

export function ProviderIcon({ provider, size = 'md' }: { provider: CloudProvider; size?: 'md' | 'lg' }) {
  return (
    <span
      className={
        size === 'lg'
          ? 'flex size-10 shrink-0 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-950 [&_svg]:size-5'
          : 'flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 [&_svg]:size-4'
      }
      style={{ color: inkColor(provider.color) }}
    >
      {provider.icon}
    </span>
  );
}

function ProviderCard({ provider, summary }: { provider: CloudProvider; summary: SourceSummary | undefined }) {
  return (
    <Link to={provider.id} className="group block focus-visible:outline-none">
      <Card className="flex h-full flex-col gap-3 p-4 transition-colors group-hover:border-zinc-700 group-focus-visible:border-accent-500/60">
        <div className="flex items-start gap-3">
          <ProviderIcon provider={provider} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="truncate text-[13px] font-semibold text-zinc-100">{provider.label}</h3>
              <ChevronRight className="ml-auto size-4 shrink-0 text-zinc-600 transition-colors group-hover:text-zinc-300" />
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{provider.tagline}</p>
          </div>
        </div>
        <ul className="flex flex-col gap-1 text-xs text-zinc-400">
          {provider.capabilities.map((c) => (
            <li key={c} className="flex items-center gap-2">
              <span className="size-1 shrink-0 rounded-full bg-zinc-600" />
              {c}
            </li>
          ))}
        </ul>
        <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
          <SignalBadges signals={provider.signals} />
          {provider.alerting && (
            <Badge tone="rose" icon={<Siren />}>
              Paging
            </Badge>
          )}
          <span className="ml-auto">
            <LiveBadge lastSeenAt={summary?.lastSeenAt ?? null} />
          </span>
        </div>
      </Card>
    </Link>
  );
}

function ProviderPage() {
  const { provider: id } = useParams();
  const provider = cloudProvider(id);
  const summary = useTelemetrySources().data?.find((s) => s.source === provider?.source);
  useDocumentTitle(provider ? `${provider.label} · Data sources` : 'Data sources');
  if (!provider) return <NotFound />;
  const Page = provider.page;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        <Link to="/data-sources/cloud" className="inline-flex w-fit items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300">
          <ArrowLeft className="size-3.5" />
          All cloud providers
        </Link>
        <div className="flex items-start gap-3">
          <ProviderIcon provider={provider} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-zinc-100">{provider.label}</h2>
              <LiveBadge lastSeenAt={summary?.lastSeenAt ?? null} />
            </div>
            <p className="mt-0.5 text-xs text-zinc-500">{provider.tagline}</p>
          </div>
        </div>
      </div>
      <Suspense fallback={<LoadingState />}>
        <Page />
      </Suspense>
    </div>
  );
}
