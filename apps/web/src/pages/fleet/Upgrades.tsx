import type { FleetKind, FleetTargetVersion } from '@shared/fleet';
import { clsx } from 'clsx';
import { ArrowUpCircle, Crosshair, ListFilter, Pencil, X } from 'lucide-react';
import { useState } from 'react';
import { CodeBlock, EmptyState, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { Field, Input, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useDocumentTitle } from '../../lib/hooks';
import { useClearTarget, useFleetTargets, useSetTarget } from './api';
import { FleetHeader, KindIcon, StackedBar } from './util';

const kindOf = (key: string) => (key.includes(':') ? key.slice(0, key.indexOf(':')) : key) as FleetKind;

export default function UpgradesPage() {
  useDocumentTitle('Fleet upgrades');
  const q = useFleetTargets();
  const [editing, setEditing] = useState<FleetTargetVersion | null>(null);
  return (
    <div>
      <FleetHeader tab="upgrades" />
      <p className="mb-4 max-w-3xl text-sm text-zinc-400">
        Pick the version each kind of agent should run. Agents behind it show as outdated in the inventory, version-drift rules page on them, and each card lists the commands that upgrade
        them.
      </p>
      <QueryState query={q}>
        {(targets) =>
          targets.length ? (
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              {targets.map((t) => (
                <TargetCard key={t.key} target={t} onEdit={() => setEditing(t)} />
              ))}
            </div>
          ) : (
            <EmptyState icon={<ArrowUpCircle />} title="Nothing to upgrade yet" description="Versions show up here once collectors, runners or SDKs connect and report what they run." />
          )
        }
      </QueryState>
      {editing && <TargetModal target={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function TargetCard({ target: t, onEdit }: { target: FleetTargetVersion; onEdit: () => void }) {
  const canEdit = useCan('responder');
  const clear = useClearTarget();
  const upToDate = t.agents - t.behind;
  const remove = async () => {
    if (await confirmDialog({ title: `Clear the target for ${t.label}?`, message: 'Its agents stop showing as outdated and version-drift rules stop watching them.', confirmLabel: 'Clear target' }))
      clear.mutate(t.key);
  };
  return (
    <SectionCard
      icon={<KindIcon kind={kindOf(t.key)} className="size-4" />}
      title={t.label}
      description={
        t.version ? (
          <>
            Target <span className="font-mono text-zinc-200">{t.version}</span>
            {t.updatedAt && (
              <>
                {' '}
                · set <RelativeTime value={t.updatedAt} />
              </>
            )}
          </>
        ) : (
          'No target version'
        )
      }
      actions={
        canEdit && (
          <div className="flex items-center gap-1">
            {t.version && (
              <Button size="sm" variant="ghost" icon={<X />} onClick={remove}>
                Clear
              </Button>
            )}
            <Button size="sm" variant={t.version ? 'secondary' : 'primary'} icon={t.version ? <Pencil /> : <Crosshair />} onClick={onEdit}>
              {t.version ? 'Change' : 'Set target'}
            </Button>
          </div>
        )
      }
      bodyClassName="flex flex-col gap-4 p-4"
    >
      <div>
        <div className="mb-1.5 flex items-baseline justify-between text-xs">
          <span className="text-zinc-400">
            {t.agents} agent{t.agents === 1 ? '' : 's'}
            {t.version ? (
              t.behind ? (
                <span className="text-amber-300">
                  {' '}
                  · {t.behind} behind {t.version}
                </span>
              ) : (
                <span className="text-emerald-300"> · all on {t.version} or newer</span>
              )
            ) : null}
          </span>
          <ButtonLink size="sm" variant="ghost" icon={<ListFilter />} to={`/fleet/inventory?kind=${kindOf(t.key)}`}>
            Agents
          </ButtonLink>
        </div>
        {t.version && (
          <StackedBar
            total={t.agents}
            segments={[
              { key: 'ok', n: upToDate, cls: 'bg-emerald-500', label: 'Up to date' },
              { key: 'behind', n: t.behind, cls: 'bg-amber-500', label: 'Behind' },
            ]}
          />
        )}
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {t.running.map((r) => (
            <Badge key={r.version} tone={!t.version ? 'neutral' : r.behind ? 'amber' : 'emerald'} title={`${r.count} agent${r.count === 1 ? '' : 's'} on ${r.version}`}>
              <span className="font-mono">{r.version}</span>
              <span className="ml-1 opacity-70">×{r.count}</span>
            </Badge>
          ))}
        </div>
      </div>
      {t.notes && <p className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs whitespace-pre-wrap text-zinc-300">{t.notes}</p>}
      {t.commands.length > 0 && (
        <div className={clsx('flex flex-col gap-2', !t.version && 'opacity-80')}>
          {t.commands.map((c) => (
            <CodeBlock key={c.label} label={c.label} code={c.command} wrap />
          ))}
        </div>
      )}
    </SectionCard>
  );
}

function TargetModal({ target: t, onClose }: { target: FleetTargetVersion; onClose: () => void }) {
  const newest = [...t.running].sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0]?.version ?? '';
  const [version, setVersion] = useState(t.version ?? newest);
  const [notes, setNotes] = useState(t.notes);
  const save = useSetTarget(onClose);
  return (
    <Modal
      open
      onClose={onClose}
      icon={<Crosshair />}
      title={`Target version for ${t.label}`}
      description="Agents running anything older count as outdated."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!version.trim()} loading={save.isPending} onClick={() => save.mutate({ key: t.key, version: version.trim(), notes: notes.trim() || undefined })}>
            Save target
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Version" required>
          <Input mono value={version} onChange={(e) => setVersion(e.target.value)} placeholder="1.5.0" autoFocus />
          {t.running.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
              Running now:
              {t.running.map((r) => (
                <button
                  key={r.version}
                  type="button"
                  onClick={() => setVersion(r.version)}
                  className={clsx('rounded px-1.5 py-0.5 font-mono', r.version === version ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700')}
                >
                  {r.version}
                </button>
              ))}
            </div>
          )}
        </Field>
        <Field label="Notes" hint="Why this version, or what to watch for">
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} maxLength={1000} />
        </Field>
      </div>
    </Modal>
  );
}
