import { clsx } from 'clsx';
import { Biohazard, Boxes, Cloud, FileText, Globe, KeyRound, type LucideIcon, Package, ShieldCheck, Terminal } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { SiemContentPack } from '@shared/siem';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useContentPacks, useEnablePack, useSiemSettings } from './api';
import { logsUrl, SecurityHeader } from './common';

const PACK_ICONS: Record<string, LucideIcon> = {
  'aws-cloudtrail': Cloud,
  'kubernetes-audit': Boxes,
  okta: KeyRound,
  linux: Terminal,
  web: Globe,
  opsvorn: ShieldCheck,
  'threat-intel': Biohazard,
};

export default function PacksPage() {
  useDocumentTitle('Content packs');
  const packs = useContentPacks();
  return (
    <div>
      <SecurityHeader tab="packs" />
      <p className="-mt-1 mb-4 max-w-3xl text-[13px] text-zinc-400">
        Each pack bundles out-of-the-box detection rules for one log source, mapped to MITRE ATT&CK. Send the logs with the documented fields and enable the rules; defaults can be
        tuned and restored at any time.
      </p>
      {packs.error && !packs.data ? (
        <ErrorState error={packs.error} onRetry={() => void packs.refetch()} />
      ) : !packs.data ? (
        <LoadingState />
      ) : packs.data.length === 0 ? (
        <EmptyState icon={<Package />} title="No content packs" />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {packs.data.map((p) => (
            <PackCard key={p.id} pack={p} />
          ))}
        </div>
      )}
    </div>
  );
}

function PackCard({ pack }: { pack: SiemContentPack }) {
  const isAdmin = useCan('admin');
  const enable = useEnablePack();
  const settings = useSiemSettings();
  const [allFields, setAllFields] = useState(false);
  const Icon = PACK_ICONS[pack.id] ?? Package;
  const receiving = pack.logs24h > 0;
  const pct = pack.rules ? Math.round((pack.enabledRules / pack.rules) * 100) : 0;
  const fields = allFields ? pack.fields : pack.fields.slice(0, 4);
  const now = Date.now();
  const forwarderOff = pack.id === 'opsvorn' && settings.data && !settings.data.settings.auditForwarder;
  const busy = enable.isPending && enable.variables?.pack === pack.id;

  return (
    <Card className="flex flex-col p-0">
      <div className="flex items-start gap-3 p-4 pb-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300">
          <Icon className="size-[18px]" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[14px] font-semibold text-zinc-50">{pack.name}</h3>
            {pack.id === 'threat-intel' ? (
              <Badge tone="violet">All sources</Badge>
            ) : receiving ? (
              <Badge tone="emerald" title="Logs matching the pack source in the last 24 hours">
                <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
                {pluralize(pack.logs24h, 'log')} / 24h
              </Badge>
            ) : (
              <Badge tone="neutral" title="No logs matched the pack source in the last 24 hours">
                No logs in 24h
              </Badge>
            )}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-zinc-400">{pack.description}</p>
        </div>
      </div>

      <div className="px-4">
        <div className="flex items-center justify-between text-xs">
          <Link to={`/security/rules?pack=${encodeURIComponent(pack.id)}`} className="text-zinc-300 hover:text-zinc-50">
            <span className="tabular font-medium text-zinc-100">{pack.enabledRules}</span> of {pluralize(pack.rules, 'rule')} enabled
          </Link>
          <span className="tabular text-zinc-500">{pct}%</span>
        </div>
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-800/80">
          <div className={clsx('h-full rounded-full transition-all', pct === 100 ? 'bg-emerald-500' : 'bg-accent-500')} style={{ width: `${pct}%` }} />
        </div>
        {forwarderOff && (
          <p className="mt-2 text-[11.5px] text-amber-300/90">
            The audit forwarder is off, so these rules see no logs.{' '}
            <Link to="/security/settings" className="underline decoration-amber-400/40 underline-offset-2 hover:text-amber-200">
              Turn it on in Settings
            </Link>
          </p>
        )}
      </div>

      <div className="mt-3 border-t border-zinc-800/70 px-4 py-3">
        <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Log source</div>
        <code className="block truncate rounded bg-zinc-950/60 px-2 py-1 font-mono text-[11.5px] text-zinc-300">{pack.sourceQuery}</code>
        {pack.fields.length > 0 && (
          <>
            <div className="mt-3 mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Fields the rules use</div>
            <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11.5px]">
              {fields.map((f) => (
                <div key={f.field} className="contents">
                  <dt className="truncate font-mono text-zinc-300">{f.field}</dt>
                  <dd className="truncate text-zinc-500" title={f.description}>
                    {f.description}
                  </dd>
                </div>
              ))}
            </dl>
            {pack.fields.length > 4 && (
              <button type="button" className="mt-1.5 text-[11.5px] text-accent-300 hover:text-accent-200" onClick={() => setAllFields((v) => !v)}>
                {allFields ? 'Show fewer' : `Show all ${pluralize(pack.fields.length, 'field')}`}
              </button>
            )}
          </>
        )}
      </div>

      <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-zinc-800/70 px-4 py-3">
        <Link to={`/security/rules?pack=${encodeURIComponent(pack.id)}`} className="inline-flex items-center gap-1 text-xs text-zinc-300 hover:text-zinc-50">
          <ShieldCheck className="size-3.5" /> Rules
        </Link>
        {pack.id === 'threat-intel' ? (
          <Link to="/security/intel" className="inline-flex items-center gap-1 text-xs text-zinc-300 hover:text-zinc-50">
            <Biohazard className="size-3.5" /> Indicator lists
          </Link>
        ) : (
          <Link to={logsUrl(pack.sourceQuery, now - 86_400_000, now)} className="inline-flex items-center gap-1 text-xs text-zinc-300 hover:text-zinc-50">
            <FileText className="size-3.5" /> Logs
          </Link>
        )}
        {isAdmin && (
          <div className="ml-auto flex items-center gap-2">
            {pack.enabledRules > 0 && (
              <Button size="xs" variant="ghost" loading={busy && enable.variables?.enabled === false} onClick={() => enable.mutate({ pack: pack.id, enabled: false })}>
                Disable all
              </Button>
            )}
            {pack.enabledRules < pack.rules && (
              <Button size="xs" variant="secondary" loading={busy && enable.variables?.enabled === true} onClick={() => enable.mutate({ pack: pack.id, enabled: true })}>
                Enable all
              </Button>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
