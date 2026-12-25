import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { AlertTriangle, CircleDot, Info, Mail, PhoneCall, Siren } from 'lucide-react';
import { useEffect, useState } from 'react';
import { CodeBlock, CopyButton, Tabs } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Logo } from '../../components/Logo';
import { Badge, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { inkColor } from '../../lib/colors';
import { pluralize } from '../../lib/format';
import { notifyApi, type Catalog, type CatalogChannel, type Config, type PreviewResult, type PreviewVisual, type RequestSpec, type SampleId } from './notifyApi';

type Tone = 'neutral' | 'accent' | 'emerald' | 'rose' | 'amber' | 'sky' | 'orange' | 'violet' | 'slate';

const STATE_TONES: Record<string, Tone> = {
  triggered: 'rose',
  down: 'rose',
  reminder: 'orange',
  degraded: 'amber',
  acknowledged: 'amber',
  resolved: 'emerald',
  up: 'emerald',
  notice: 'sky',
  test: 'violet',
};

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function pretty(body: string | undefined): string {
  if (!body) return '';
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function Fields({ fields }: { fields: PreviewVisual['fields'] }) {
  if (!fields.length) return null;
  return (
    <dl className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-1.5">
      {fields.map((f) => (
        <div key={f.name} className="min-w-0">
          <dt className="text-[10.5px] font-semibold text-zinc-400">{f.name}</dt>
          <dd className="truncate text-xs text-zinc-300" title={f.value}>
            {f.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Links({ links }: { links: PreviewVisual['links'] }) {
  if (!links.length) return null;
  return (
    <div className="mt-3 flex flex-wrap gap-1.5">
      {links.map((l) => (
        <span key={l.label + l.url} title={l.url} className="rounded-md border border-zinc-700 bg-zinc-800/60 px-2 py-1 text-[11px] font-medium text-zinc-200">
          {l.label}
        </span>
      ))}
    </div>
  );
}

const Body = ({ text, clamp }: { text: string; clamp?: boolean }) =>
  text ? <p className={clsx('mt-1 text-xs leading-relaxed break-words whitespace-pre-wrap text-zinc-300', clamp && 'line-clamp-6')}>{text}</p> : null;

function AppHeader({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-[11px] text-zinc-500">
      <Logo className="size-5" />
      <span className="font-semibold text-zinc-200">Opsvorn</span>
      <span className="rounded bg-zinc-800 px-1 text-[9px] font-semibold tracking-wide text-zinc-400">APP</span>
      <span>now</span>
      <span className="ml-auto truncate text-zinc-600">{label}</span>
    </div>
  );
}

function ChatVisual({ v, label }: { v: PreviewVisual; label: string }) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3">
      <AppHeader label={label} />
      <div className="mt-2 rounded-r-md border-l-4 bg-zinc-950/40 py-2 pr-2 pl-3" style={{ borderColor: v.color }}>
        <p className="text-[13px] font-semibold text-zinc-100">
          {v.emoji} {v.title}
        </p>
        <Body text={v.text} />
        <Fields fields={v.fields} />
        <Links links={v.links} />
      </div>
    </div>
  );
}

function SmsVisual({ v }: { v: PreviewVisual }) {
  const sms = v.sms ?? { text: v.text, encoding: 'GSM-7' as const, chars: v.text.length, segments: 1 };
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="w-full max-w-xs rounded-[26px] border border-zinc-700 bg-zinc-950 px-3 pt-3 pb-5 shadow-lg">
        <div className="mx-auto mb-3 h-1 w-12 rounded-full bg-zinc-800" />
        <p className="text-center text-[10px] text-zinc-500">Text Message · Today now</p>
        <div className="mt-2 max-w-[88%] rounded-2xl rounded-bl-md bg-zinc-800 px-3 py-2 text-[12.5px] leading-snug break-words whitespace-pre-wrap text-zinc-100">{sms.text}</div>
      </div>
      <p className="tabular text-[11px] text-zinc-500">
        {pluralize(sms.chars, 'character')} · {pluralize(sms.segments, 'segment')} · {sms.encoding}
        {sms.encoding === 'UCS-2' && ' (non-GSM characters shorten each segment to 70)'}
      </p>
    </div>
  );
}

function PushVisual({ v }: { v: PreviewVisual }) {
  const push = v.push ?? { title: v.title, text: v.text };
  return (
    <div className="rounded-2xl bg-gradient-to-b from-accent-950/80 via-zinc-950 to-zinc-950 px-4 pt-4 pb-8">
      <p className="tabular text-center text-3xl font-extralight text-zinc-200">9:41</p>
      <p className="text-center text-[10px] text-zinc-500">Thursday</p>
      <div className="mt-4 rounded-2xl bg-zinc-800/80 p-3 shadow-lg ring-1 ring-white/5">
        <div className="flex items-center gap-1.5 text-[10.5px] tracking-wide text-zinc-400 uppercase">
          <Logo className="size-4" />
          Opsvorn
          <span className="ml-auto normal-case">now</span>
        </div>
        <p className="mt-1.5 text-[13px] font-semibold text-zinc-100">{push.title}</p>
        <p className="mt-0.5 line-clamp-4 text-xs leading-snug whitespace-pre-wrap text-zinc-300">{push.text}</p>
      </div>
    </div>
  );
}

function EmailVisual({ v }: { v: PreviewVisual }) {
  const email = v.email ?? { subject: v.title, html: `<pre>${v.text}</pre>` };
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/70">
      <div className="flex flex-col gap-0.5 border-b border-zinc-800 px-3 py-2 text-xs">
        <span className="flex items-center gap-1.5 text-zinc-500">
          <Mail className="size-3.5" /> From <span className="text-zinc-300">Opsvorn</span>
        </span>
        <span className="truncate font-medium text-zinc-100" title={email.subject}>
          {email.subject}
        </span>
      </div>
      <iframe title="Email preview" sandbox="" srcDoc={email.html} className="h-[30rem] w-full bg-white" />
    </div>
  );
}

function VoiceVisual({ v }: { v: PreviewVisual }) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
      <div className="flex items-center gap-2.5">
        <span className="flex size-9 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-300 [&_svg]:size-4">
          <PhoneCall />
        </span>
        <span>
          <span className="block text-[13px] font-medium text-zinc-100">Incoming call from Opsvorn</span>
          <span className="block text-[11px] text-zinc-500">Read aloud when answered</span>
        </span>
      </div>
      <blockquote className="mt-3 border-l-2 border-emerald-500/40 pl-3 text-[13px] leading-relaxed text-zinc-300 italic">“{v.voice?.script ?? v.text}”</blockquote>
    </div>
  );
}

function IncidentVisual({ v, label }: { v: PreviewVisual; label: string }) {
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/70">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2 text-[11px] text-zinc-400">
        <Siren className="size-3.5" style={{ color: inkColor(v.color) }} />
        <span className="font-medium text-zinc-300">{label}</span>
        <span className="ml-auto flex gap-1">
          <Badge tone={STATE_TONES[v.state] ?? 'neutral'}>{v.state}</Badge>
          <Badge tone="slate">{v.severity}</Badge>
        </span>
      </div>
      <div className="p-3">
        <p className="text-[13px] font-semibold text-zinc-100">{v.title}</p>
        <Body text={v.text} clamp />
        <Fields fields={v.fields} />
        <Links links={v.links} />
      </div>
    </div>
  );
}

function TicketVisual({ v }: { v: PreviewVisual }) {
  const resolved = v.state === 'resolved' || v.state === 'up';
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/70">
      <div className="flex items-start gap-2 px-3 pt-3">
        <CircleDot className={clsx('mt-0.5 size-4 shrink-0', resolved ? 'text-violet-400' : 'text-emerald-400')} />
        <p className="text-[13px] font-semibold text-zinc-100">{v.title}</p>
      </div>
      <div className="mt-2 flex gap-1 px-3">
        <Badge tone="accent">opsvorn</Badge>
        <Badge tone={STATE_TONES[v.state] ?? 'neutral'}>{v.severity}</Badge>
      </div>
      <div className="m-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-zinc-300">
        {[v.text, v.fields.map((f) => `${f.name}: ${f.value}`).join('\n')].filter(Boolean).join('\n\n')}
      </div>
      <p className="border-t border-zinc-800 px-3 py-2 text-[11px] text-zinc-500">
        {resolved ? 'Comments on the open ticket, then closes it.' : v.state === 'acknowledged' ? 'Comments on the open ticket.' : 'Opens one ticket per alert; repeats comment on it instead of duplicating.'}
      </p>
    </div>
  );
}

function Visual({ result, entry }: { result: PreviewResult; entry: CatalogChannel }) {
  const v = result.visual;
  switch (v.kind) {
    case 'sms':
      return <SmsVisual v={v} />;
    case 'push':
      return <PushVisual v={v} />;
    case 'email':
      return <EmailVisual v={v} />;
    case 'voice':
      return <VoiceVisual v={v} />;
    case 'incident':
      return <IncidentVisual v={v} label={entry.label} />;
    case 'ticket':
      return <TicketVisual v={v} />;
    case 'webhook': {
      const body = result.requests[0]?.body;
      return body !== undefined ? (
        <CodeBlock code={pretty(body)} label={result.requests[0]!.transport === 'mqtt' ? 'Published payload' : 'Request body'} />
      ) : (
        <CodeBlock code={JSON.stringify(result.message ?? { title: v.title, text: v.text, fields: v.fields }, null, 2)} label="Message" />
      );
    }
    default:
      return <ChatVisual v={v} label={entry.label} />;
  }
}

function Request({ spec, index, total }: { spec: RequestSpec; index: number; total: number }) {
  const headers = Object.entries(spec.headers);
  const body = pretty(spec.body);
  return (
    <div className="flex flex-col gap-2">
      {total > 1 && (
        <p className="text-[11px] font-medium text-zinc-400">
          {index + 1}. {spec.label ?? `Request ${index + 1}`}
        </p>
      )}
      <div className="flex min-w-0 items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5">
        <span className="rounded bg-accent-500/15 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-accent-200">{spec.method}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-200" title={spec.url}>
          {spec.url}
        </span>
        <CopyButton text={spec.url} size="xs" />
      </div>
      {headers.length > 0 && (
        <table className="w-full table-fixed text-left font-mono text-[11px]">
          <tbody>
            {headers.map(([k, val]) => (
              <tr key={k} className="align-top">
                <td className="w-2/5 truncate py-0.5 pr-2 text-zinc-500" title={k}>
                  {k}
                </td>
                <td className="py-0.5 break-all text-zinc-300">{val}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {body && <CodeBlock code={body} wrap />}
    </div>
  );
}

/** The live preview: what recipients will see and the exact request Opsvorn will make. */
export function PreviewPane({ entry, config, channelId, catalog }: { entry: CatalogChannel; config: Config; channelId?: string; catalog: Catalog }) {
  const [sample, setSample] = useState<SampleId>('triggered');
  const [tab, setTab] = useState<'visual' | 'request'>('visual');
  const debounced = useDebounced(config, 300);
  const key = JSON.stringify(debounced);
  const preview = useQuery({
    queryKey: ['notify', 'preview', entry.type, channelId ?? null, sample, key],
    queryFn: () => notifyApi.preview({ type: entry.type, config: debounced, sample, channelId }),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
  const result = preview.data;
  const requests = result?.requests ?? [];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3 className="text-xs font-semibold text-zinc-300">Live preview</h3>
        {preview.isFetching && <Spinner className="size-3" />}
        <SegmentedControl
          size="sm"
          className="ml-auto"
          value={sample}
          onChange={setSample}
          options={catalog.samples.map((s) => ({ value: s.id, label: s.label }))}
        />
      </div>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'visual', label: 'What they’ll see' },
          { value: 'request', label: 'Exact request', count: result && !result.builtIn ? requests.length : null },
        ]}
      />
      {preview.error && !result ? (
        <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">Preview unavailable: {errorMessage(preview.error)}</p>
      ) : !result ? (
        <div className="flex h-40 items-center justify-center">
          <Spinner />
        </div>
      ) : (
        <>
          {result.error && (
            <p className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" role="alert">
              <AlertTriangle className="mt-px size-3.5 shrink-0" />
              <span className="break-words">{result.error}</span>
            </p>
          )}
          {result.note && (
            <p className="flex items-start gap-2 rounded-lg border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
              <Info className="mt-px size-3.5 shrink-0" />
              {result.note}
            </p>
          )}
          <div className={clsx('transition-opacity', (preview.isPlaceholderData || (result.note && !requests.length && !result.builtIn)) && 'opacity-60')}>
            {tab === 'visual' ? (
              <Visual result={result} entry={entry} />
            ) : result.builtIn ? (
              <div className="flex flex-col gap-2">
                <p className="text-[11px] text-zinc-500">Built-in channel: Opsvorn renders this message and the provider formats it for {entry.label}.</p>
                <CodeBlock code={JSON.stringify(result.message ?? {}, null, 2)} label="Rendered message" wrap />
              </div>
            ) : requests.length ? (
              <div className="flex flex-col gap-4">
                {requests.map((r, i) => (
                  <Request key={i} spec={r} index={i} total={requests.length} />
                ))}
                <p className="text-[11px] text-zinc-500">Secrets are masked here; the real request uses the stored values.</p>
              </div>
            ) : (
              <p className="py-8 text-center text-xs text-zinc-500">No request is made for this message.</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
