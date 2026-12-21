import type { PackDetail, PackSourceGuide } from '@shared/packs';
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ChevronRight, KeyRound, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { CodeBlock, RelativeTime, SectionCard } from '../../components/data';
import { Input } from '../../components/form';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { fillKey, packsApi, setSnippetKey, usePackIngestKeys, useSnippetKey } from './api';
import type { PackTab } from './PackPage';
import { Callout, Paragraphs, plural, schemeLabel, sourceLabel, SOURCE_ICONS } from './parts';

const LANGUAGES: Record<string, string> = {
  bash: 'Shell',
  yaml: 'YAML',
  go: 'Go',
  groovy: 'Groovy',
  hcl: 'Terraform',
  javascript: 'JavaScript',
  powershell: 'PowerShell',
  python: 'Python',
  json: 'JSON',
};

const usesKey = (g: PackSourceGuide) => g.steps.some((s) => s.snippet?.code.includes('{{ingestKey}}') || s.body?.includes('{{ingestKey}}'));

export function SetupTab({ pack, guide, onGuide, onTab }: { pack: PackDetail; guide: number; onGuide: (i: number) => void; onTab: (t: PackTab) => void }) {
  const index = Math.min(Math.max(0, guide), pack.guides.length - 1);
  const g = pack.guides[index]!;
  const Icon = SOURCE_ICONS[g.kind];
  return (
    <div className={clsx('grid items-start gap-5', pack.guides.length > 1 && 'lg:grid-cols-[240px_minmax(0,1fr)]')}>
      {pack.guides.length > 1 && (
        <nav aria-label="Setup guides" className="flex flex-col gap-1 lg:sticky lg:top-4">
          <p className="px-2.5 pb-1 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Send data with</p>
          {pack.guides.map((x, i) => {
            const XIcon = SOURCE_ICONS[x.kind];
            const active = i === index;
            return (
              <button
                key={i}
                type="button"
                onClick={() => onGuide(i)}
                aria-current={active ? 'true' : undefined}
                className={clsx(
                  'focus-ring flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                  active ? 'bg-accent-500/12 ring-1 ring-accent-500/30 ring-inset' : 'hover:bg-zinc-800/50',
                )}
              >
                <XIcon className={clsx('size-4 shrink-0', active ? 'text-accent-300' : 'text-zinc-500')} />
                <span className="min-w-0 flex-1">
                  <span className={clsx('block truncate text-[13px]', active ? 'text-zinc-50' : 'text-zinc-300')}>{x.title}</span>
                  <span className="block truncate text-[11px] text-zinc-500">
                    {plural(x.steps.length, 'step')}
                    {x.scheme && ` · ${schemeLabel(x.scheme)} names`}
                  </span>
                </span>
              </button>
            );
          })}
        </nav>
      )}

      <SectionCard
        title={g.title}
        icon={<Icon />}
        description={g.scheme ? `${sourceLabel(g.kind)} · reports ${schemeLabel(g.scheme)} metric names` : sourceLabel(g.kind)}
        bodyClassName="flex flex-col gap-5 p-4"
      >
        {usesKey(g) && <KeyPanel pack={pack} />}
        {g.kind === 'statsd' && !pack.env.statsd.enabled && (
          <Callout tone="warn" title="The StatsD listener is off">
            Start Opsvorn with <code className="font-mono text-amber-100">VIGIL_STATSD_PORT=8125</code> so it accepts StatsD packets, then point the client at this host.
          </Callout>
        )}
        <Steps guide={g} pack={pack} onTab={onTab} />
      </SectionCard>
    </div>
  );
}

function StepNumber({ n, done }: { n: number; done?: boolean }) {
  return (
    <span
      className={clsx(
        'tabular relative z-10 flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ring-1 ring-inset',
        done ? 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30' : 'bg-zinc-800 text-zinc-300 ring-zinc-700',
      )}
    >
      {done ? '✓' : n}
    </span>
  );
}

function Steps({ guide, pack, onTab }: { guide: PackSourceGuide; pack: PackDetail; onTab: (t: PackTab) => void }) {
  const key = useSnippetKey();
  const token = key?.token;
  const detected = Boolean(pack.detection?.detected);
  return (
    <ol className="flex flex-col">
      {guide.steps.map((st, i) => (
        <li key={i} className="relative flex gap-3 pb-6">
          <span aria-hidden className="absolute top-7 bottom-1 left-3 w-px bg-zinc-800" />
          <StepNumber n={i + 1} />
          <div className="min-w-0 flex-1 pt-0.5">
            <h4 className="text-[13px] font-medium text-zinc-100">{st.title}</h4>
            {st.body && <Paragraphs text={fillKey(st.body, token)} className="mt-1 max-w-3xl text-xs leading-relaxed text-zinc-400" />}
            {st.snippet && <CodeBlock className="mt-2.5" label={LANGUAGES[st.snippet.language] ?? st.snippet.language} code={fillKey(st.snippet.code, token)} />}
          </div>
        </li>
      ))}
      <li className="relative flex gap-3">
        <StepNumber n={guide.steps.length + 1} done={detected} />
        <div className="min-w-0 flex-1 pt-0.5">
          <h4 className="text-[13px] font-medium text-zinc-100">Check that data arrives</h4>
          <VerifyStatus pack={pack} onTab={onTab} />
        </div>
      </li>
    </ol>
  );
}

function VerifyStatus({ pack, onTab }: { pack: PackDetail; onTab: (t: PackTab) => void }) {
  const qc = useQueryClient();
  const canRefresh = useCan('responder');
  const d = pack.detection;
  const refresh = useAction(packsApi.refresh, {
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['packs'] }),
    success: (r) => (r.packs.find((p) => p.id === pack.id)?.detection?.detected ? `${pack.name} detected` : `No ${pack.name} data yet`),
  });
  if (d?.detected) {
    return (
      <Callout
        tone="success"
        className="mt-2"
        title={`Opsvorn is receiving ${pack.name} data`}
        action={
          (pack.metrics.length > 0 || pack.logs.length > 0) && (
            <Button size="xs" variant="ghost" onClick={() => onTab('data')}>
              See what arrives
              <ChevronRight className="size-3.5" />
            </Button>
          )
        }
      >
        {d.lastSeenAt && (
          <>
            Last data <RelativeTime value={d.lastSeenAt} />
          </>
        )}
        {d.hosts > 0 && ` from ${plural(d.hosts, 'host')}`}
        {d.services > 0 && `${d.hosts > 0 ? ' and' : ' from'} ${plural(d.services, 'service')}`}.
      </Callout>
    );
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2.5">
      <span className="relative inline-flex size-2 shrink-0">
        <span className="absolute inset-0 animate-ping rounded-full bg-amber-400/60" />
        <span className="relative size-2 rounded-full bg-amber-400" />
      </span>
      <p className="min-w-0 flex-1 text-xs leading-relaxed text-zinc-400">
        Waiting for data. Opsvorn checks for {pack.name} every minute, so it shows up here a minute or two after you start sending.
      </p>
      {canRefresh && (
        <Button size="sm" icon={<RefreshCw />} loading={refresh.isPending} onClick={() => refresh.mutate()}>
          Check now
        </Button>
      )}
    </div>
  );
}

function KeyPanel({ pack }: { pack: PackDetail }) {
  const key = useSnippetKey();
  const isAdmin = useCan('admin');
  const keys = usePackIngestKeys(isAdmin && !key);
  const [paste, setPaste] = useState('');
  const create = useAction(() => packsApi.createIngestKey(`${pack.name} integration`), {
    invalidate: ['ingest-keys'],
    success: 'Ingest key created and filled into the snippets below',
    onSuccess: (r) => setSnippetKey({ token: r.token, label: r.key.name }),
  });

  if (key) {
    return (
      <Callout
        tone="success"
        title={`The snippets use the key “${key.label}”`}
        action={
          <Button size="xs" variant="ghost" onClick={() => setSnippetKey(null)}>
            Use another key
          </Button>
        }
      >
        Copy them now: Opsvorn shows a key only when it is created, and this page forgets it when you reload.
      </Callout>
    );
  }
  const existing = keys.data?.length ?? 0;
  return (
    <div className="flex items-start gap-3 rounded-lg border border-amber-500/20 bg-amber-500/[0.04] p-3">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-amber-500/10 text-amber-300">
        <KeyRound className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-zinc-100">Fill in an ingest key</p>
        <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">
          The snippets authenticate with an ingest key and show <code className="font-mono text-zinc-300">&lt;VIGIL_INGEST_KEY&gt;</code> until you pick one.{' '}
          {isAdmin
            ? `Create a key for ${pack.name}${existing ? ` or paste one of your ${plural(existing, 'existing key')}` : ''}.`
            : 'Paste the key an admin gave you.'}{' '}
          {isAdmin && (
            <Link to="/data-sources/keys" className="text-accent-300 hover:underline">
              Manage keys
            </Link>
          )}
        </p>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {isAdmin && (
            <Button size="sm" variant="primary" icon={<KeyRound />} loading={create.isPending} onClick={() => create.mutate()}>
              Create a key
            </Button>
          )}
          <form
            className="flex min-w-56 flex-1 items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const token = paste.trim();
              if (!token) return;
              setSnippetKey({ token, label: `${token.slice(0, 8)}…` });
              setPaste('');
            }}
          >
            <Input
              inputSize="sm"
              mono
              type="password"
              autoComplete="off"
              aria-label="Paste an ingest key"
              placeholder={isAdmin ? 'or paste a key' : 'Paste a key'}
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              className="min-w-0 flex-1"
            />
            <Button size="sm" type="submit" disabled={!paste.trim()}>
              Use
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
