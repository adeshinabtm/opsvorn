import { History } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { RPA_RUN_STATUSES, RPA_RUN_TRIGGERS, type RpaRunStatus, type RpaRunTrigger } from '@shared/rpa';
import { EmptyState, PageHeader } from '../../components/data';
import { MultiSelect, Select, Toggle } from '../../components/form';
import { Card } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { useRpaBots } from './api';
import { RpaNav, RUN_STATUS_META, TRIGGER_META } from './parts';
import { RunHistory } from './RunHistory';

/** Every bot run, newest first, filterable by status, trigger and bot. */
export default function Runs() {
  useDocumentTitle('RPA runs');
  const [params, setParams] = useSearchParams();
  const bots = useRpaBots();
  const status = (params.get('status') ?? '').split(',').filter((s): s is RpaRunStatus => (RPA_RUN_STATUSES as readonly string[]).includes(s));
  const trigger = RPA_RUN_TRIGGERS.find((t) => t === params.get('trigger')) as RpaRunTrigger | undefined;
  const botId = params.get('botId') ?? '';
  const includeDebug = params.get('debug') === '1';
  const set = (key: string, value: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  const filtered = status.length > 0 || !!trigger || !!botId;

  return (
    <div>
      <PageHeader icon={<History />} title="Runs" description="Every bot run across Opsvorn, newest first. Open one for its steps, screenshots, log and trace." />
      <RpaNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="w-60">
          <MultiSelect
            options={RPA_RUN_STATUSES.map((s) => ({ value: s, label: RUN_STATUS_META[s].label }))}
            value={status}
            onChange={(v) => set('status', v.join(','))}
            placeholder="Any status"
          />
        </div>
        <Select
          className="w-44"
          value={trigger ?? ''}
          onChange={(e) => set('trigger', e.target.value || null)}
          placeholder="Any trigger"
          options={RPA_RUN_TRIGGERS.filter((t) => t !== 'debug').map((t) => ({ value: t, label: TRIGGER_META[t].label }))}
        />
        <Select
          className="w-56"
          value={botId}
          onChange={(e) => set('botId', e.target.value || null)}
          placeholder="Every bot"
          options={(bots.data ?? []).map((b) => ({ value: b.id, label: b.name }))}
        />
        <Toggle className="ml-auto" size="sm" checked={includeDebug} onChange={(v) => set('debug', v ? '1' : null)} label="Include designer tests" />
      </div>
      <Card className="overflow-hidden">
        <RunHistory
          query={{ status: status.join(',') || undefined, trigger, botId: botId || undefined, includeDebug }}
          showBot
          empty={
            <EmptyState
              icon={<History />}
              title={filtered ? 'No runs match these filters' : 'No runs yet'}
              description={filtered ? 'Clear a filter to see more runs.' : 'Runs appear here once a bot is run by hand, on a schedule or by a trigger.'}
            />
          }
        />
      </Card>
    </div>
  );
}
