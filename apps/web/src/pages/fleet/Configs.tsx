import { FLEET_CONFIG_KIND_LABELS, FLEET_CONFIG_KINDS, FLEET_CONFIG_STATE_LABELS, FLEET_CONFIG_STATES, type FleetConfigSummary } from '@shared/fleet';
import { clsx } from 'clsx';
import { FileCode2, Plus } from 'lucide-react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Menu } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useFleetConfigs } from './api';
import { CONFIG_STATE_META, FleetHeader, RolloutStatusBadge, SelectorSummary, StackedBar } from './util';

export default function ConfigsPage() {
  useDocumentTitle('Fleet configurations');
  const q = useFleetConfigs();
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const newMenu = canEdit && (
    <Menu
      trigger={({ toggle }) => (
        <Button size="sm" variant="primary" icon={<Plus />} onClick={toggle}>
          New configuration
        </Button>
      )}
      items={FLEET_CONFIG_KINDS.map((k) => ({ label: FLEET_CONFIG_KIND_LABELS[k], onClick: () => navigate(`/fleet/configs/new?kind=${k}`) }))}
    />
  );
  return (
    <div>
      <FleetHeader tab="configs" actions={newMenu} />
      <QueryState query={q}>
        {(configs) =>
          configs.length ? (
            <Card>
              <Table>
                <THead>
                  <TH>Configuration</TH>
                  <TH>Applies to</TH>
                  <TH>Version</TH>
                  <TH>Agents</TH>
                  <TH>Rollout</TH>
                  <TH priority={3} className="text-right">Updated</TH>
                </THead>
                <tbody>
                  {configs.map((c) => (
                    <ConfigRow key={c.id} c={c} onOpen={() => navigate(`/fleet/configs/${c.id}`)} />
                  ))}
                </tbody>
              </Table>
            </Card>
          ) : (
            <EmptyState
              icon={<FileCode2 />}
              title="No configurations yet"
              description="A configuration is a versioned YAML template for collectors, runners or SDKs. Variables fill in per agent, and rollouts ship new versions in stages."
              action={
                canEdit && (
                  <div className="flex flex-wrap justify-center gap-2">
                    {FLEET_CONFIG_KINDS.map((k, i) => (
                      <ButtonLink key={k} size="sm" variant={i === 0 ? 'primary' : 'secondary'} to={`/fleet/configs/new?kind=${k}`}>
                        {FLEET_CONFIG_KIND_LABELS[k]}
                      </ButtonLink>
                    ))}
                  </div>
                )
              }
            />
          )
        }
      </QueryState>
    </div>
  );
}

function ConfigRow({ c, onOpen }: { c: FleetConfigSummary; onOpen: () => void }) {
  const managed = FLEET_CONFIG_STATES.reduce((n, s) => n + (c.states[s] ?? 0), 0);
  const problems = (c.states.failed ?? 0) + (c.states.drifted ?? 0);
  return (
    <TR onClick={onOpen}>
      <TD className="max-w-96">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium text-zinc-100">{c.name}</span>
          <Badge tone="neutral">{FLEET_CONFIG_KIND_LABELS[c.kind]}</Badge>
        </div>
        {c.description && <div className="mt-0.5 truncate text-xs text-zinc-500">{c.description}</div>}
      </TD>
      <TD className="max-w-64">
        <SelectorSummary selector={c.selector} className="block truncate" />
        {c.priority !== 0 && <span className="text-[11px] text-zinc-500">priority {c.priority}</span>}
      </TD>
      <TD className="text-xs whitespace-nowrap">
        <span className="font-medium text-zinc-200">v{c.currentVersion}</span>
        {c.deployedVersion !== null && c.deployedVersion !== c.currentVersion && <span className="text-zinc-500"> · v{c.deployedVersion} deployed</span>}
        {c.deployedVersion === null && <span className="text-zinc-500"> · not rolled out</span>}
      </TD>
      <TD className="w-56">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="whitespace-nowrap text-zinc-300">
            {managed} of {c.matching} managed
          </span>
          {problems > 0 && (
            <span className={clsx('whitespace-nowrap', c.states.failed ? 'text-rose-300' : 'text-amber-300')}>
              {problems} {c.states.failed ? (c.states.drifted ? 'off' : 'rejected') : 'drifted'}
            </span>
          )}
        </div>
        <StackedBar
          className="mt-1.5"
          total={Math.max(c.matching, managed)}
          segments={FLEET_CONFIG_STATES.map((s) => ({ key: s, n: c.states[s] ?? 0, cls: CONFIG_STATE_META[s].bar, label: FLEET_CONFIG_STATE_LABELS[s] }))}
        />
      </TD>
      <TD>
        {c.activeRollout ? (
          <Link to={`/fleet/rollouts/${c.activeRollout.id}`} onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1.5">
            <RolloutStatusBadge status={c.activeRollout.status} />
          </Link>
        ) : c.deployedAt ? (
          <span className="text-xs whitespace-nowrap text-zinc-500">
            Deployed <RelativeTime value={c.deployedAt} />
          </span>
        ) : (
          <span className="text-xs text-zinc-600">—</span>
        )}
      </TD>
      <TD priority={3} className="text-right text-xs text-zinc-400">
        <RelativeTime value={c.updatedAt} />
      </TD>
    </TR>
  );
}
