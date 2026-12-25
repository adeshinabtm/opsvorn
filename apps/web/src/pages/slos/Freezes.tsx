import { CheckCircle2, Search, Snowflake, Terminal } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { SloFreezeState } from '@shared/slo';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { errorMessage } from '../../lib/api';
import { formatDateTime, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { CodeBlock, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Input, SegmentedControl } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { sloApi, useSloFreezes } from './api';
import { FreezeModal } from './FreezeModal';
import type { FreezeItem } from './types';

function CheckService() {
  const [service, setService] = useState('');
  const [result, setResult] = useState<SloFreezeState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const check = async () => {
    if (!service.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await sloApi.freezeState(service.trim()));
    } catch (err) {
      setResult(null);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SectionCard title="Can this service ship?" icon={<Search />} description="The answer your deploy pipeline gets for a service name.">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void check();
        }}
      >
        <Input aria-label="Service name" placeholder="checkout" value={service} onChange={(e) => setService(e.target.value)} className="flex-1" />
        <Button type="submit" loading={busy} disabled={!service.trim()}>
          Check
        </Button>
      </form>
      {error && <p className="mt-3 text-xs text-rose-300">{error}</p>}
      {result && (
        <div className="mt-3 text-xs">
          {result.frozen ? (
            <div className="flex flex-col gap-1.5">
              <span className="inline-flex items-center gap-1.5 font-medium text-sky-200">
                <Snowflake className="size-3.5" /> {result.service} is frozen
              </span>
              {result.freezes.map((f) => (
                <span key={f.id} className="text-zinc-400">
                  {f.reason}
                  {f.endsAt ? ` (until ${formatDateTime(f.endsAt)})` : ''}
                </span>
              ))}
            </div>
          ) : (
            <span className="inline-flex items-center gap-1.5 font-medium text-emerald-300">
              <CheckCircle2 className="size-3.5" /> {result.service} can ship: no active freeze
            </span>
          )}
        </div>
      )}
    </SectionCard>
  );
}

function statusOf(f: FreezeItem): { label: string; tone: 'sky' | 'neutral' | 'slate' } {
  if (f.active) return { label: 'Active', tone: 'sky' };
  if (f.endedBy) return { label: 'Lifted', tone: 'neutral' };
  return { label: 'Ended', tone: 'slate' };
}

export default function Freezes() {
  useDocumentTitle('Release freezes');
  const canEdit = useCan('responder');
  const [state, setState] = useState<'active' | 'all'>('active');
  const [open, setOpen] = useState(false);
  const freezes = useSloFreezes(state);
  const lift = useAction((id: string) => sloApi.liftFreeze(id), { invalidate: ['slo-freezes', 'slos', 'slo'], success: 'Release freeze lifted' });
  const origin = typeof window === 'undefined' ? 'https://opsvorn.example.com' : window.location.origin;
  const snippet = [
    '# Fails the job while any release freeze covers the service',
    `curl -fsS -H "Authorization: Bearer $OPSVORN_API_KEY" \\`,
    `  "${origin}/api/v1/slos/freeze?service=checkout" | jq -e '.frozen == false'`,
  ].join('\n');

  const onLift = async (f: FreezeItem) => {
    if (
      f.source === 'policy' &&
      !(await confirmDialog({
        title: 'Lift this release freeze?',
        message: 'An error-budget policy started it. Releases unfreeze until the policy clears and triggers again.',
        confirmLabel: 'Lift freeze',
      }))
    )
      return;
    lift.mutate(f.id);
  };

  const list = freezes.data ?? [];
  return (
    <>
      <PageHeader
        back={{ to: '/slos', label: 'SLOs' }}
        title="Release freezes"
        description="Error-budget policies freeze a service's releases when its budget runs low; you can also freeze by hand. Deploy tooling asks Opsvorn before shipping."
        icon={<Snowflake />}
        actions={
          canEdit && (
            <Button variant="primary" icon={<Snowflake />} onClick={() => setOpen(true)}>
              Freeze releases
            </Button>
          )
        }
      />
      {open && <FreezeModal onClose={() => setOpen(false)} />}
      <div className="mb-3 flex items-center gap-3">
        <SegmentedControl
          options={[
            { value: 'active', label: 'Active' },
            { value: 'all', label: 'All' },
          ]}
          value={state}
          onChange={setState}
        />
      </div>
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <Card className="overflow-hidden">
          {freezes.isLoading ? (
            <LoadingState />
          ) : freezes.error ? (
            <ErrorState error={freezes.error} onRetry={() => void freezes.refetch()} />
          ) : !list.length ? (
            <EmptyState
              icon={<Snowflake />}
              title={state === 'active' ? 'Nothing is frozen' : 'No release freezes yet'}
              description="Add an error-budget policy with a release freeze to an SLO, or freeze a service by hand."
            />
          ) : (
            <Table>
              <THead>
                <TH>Services</TH>
                <TH>Reason</TH>
                <TH>Source</TH>
                <TH>Started</TH>
                <TH>Ends</TH>
                <TH>Status</TH>
                <TH className="w-20" />
              </THead>
              <tbody>
                {list.map((f) => {
                  const s = statusOf(f);
                  return (
                    <TR key={f.id}>
                      <TD>
                        <div className="flex flex-wrap gap-1">
                          {f.services.map((n) => (
                            <Badge key={n} tone="sky">
                              {n}
                            </Badge>
                          ))}
                        </div>
                      </TD>
                      <TD className="max-w-[320px] text-xs text-zinc-300">{f.reason}</TD>
                      <TD className="text-xs">
                        {f.source === 'policy' ? 'Error-budget policy' : 'Manual'}
                        {f.sloId && (
                          <Link to={`/slos/${f.sloId}`} className="block text-accent-300 hover:text-accent-200">
                            {f.sloName ?? 'SLO'}
                          </Link>
                        )}
                      </TD>
                      <TD className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(f.startedAt, { year: 'numeric' })}>
                        {relativeTime(f.startedAt)}
                      </TD>
                      <TD className="text-xs whitespace-nowrap text-zinc-400">
                        {f.endedAt ? formatDateTime(f.endedAt) : f.endsAt ? formatDateTime(f.endsAt) : 'Until lifted'}
                      </TD>
                      <TD>
                        <Badge tone={s.tone}>{s.label}</Badge>
                        {f.endedBy && <div className="mt-0.5 text-[11px] text-zinc-500">by {f.endedBy}</div>}
                      </TD>
                      <TD className="text-right">
                        {canEdit && f.active && (
                          <Button size="xs" loading={lift.isPending && lift.variables === f.id} onClick={() => void onLift(f)}>
                            Lift
                          </Button>
                        )}
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card>
        <div className="flex flex-col gap-4">
          <CheckService />
          <SectionCard title="Gate deploys" icon={<Terminal />} description="Add a step like this to CI before the deploy job. It needs an API key with viewer access.">
            <CodeBlock code={snippet} label="Shell" wrap />
          </SectionCard>
        </div>
      </div>
    </>
  );
}
