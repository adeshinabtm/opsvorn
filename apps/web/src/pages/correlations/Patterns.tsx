import { RefreshCw, RotateCcw, Sparkles, Target } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { CorrelationSuggestion } from '@shared/correlation';
import { EmptyState, QueryState, RelativeTime } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDuration, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { correlationApi, useSuggestions, type SuggestionFilter } from './api';

export default function Patterns() {
  useDocumentTitle('Alert patterns');
  const [status, setStatus] = useState<SuggestionFilter>('new');
  const list = useSuggestions(status);
  const canEdit = useCan('admin');
  const learn = useAction(correlationApi.learn, {
    invalidate: [['correlations']],
    success: (r) => (r.patterns ? `${pluralize(r.patterns, 'pattern')} in the alert history` : 'No alerts that keep firing together'),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="min-w-0 flex-1 basis-72 text-xs text-zinc-500">
          Once a day Opsvorn reads the alerts of the last {list.data?.days ?? 30} days and looks for ones that keep firing together. Nothing is grouped until you turn a pattern into a rule.
          {list.data?.learnedAt && (
            <>
              {' '}
              Last checked <RelativeTime value={list.data.learnedAt} />.
            </>
          )}
        </p>
        {canEdit && (
          <Button size="sm" variant="secondary" icon={<RefreshCw />} loading={learn.isPending} onClick={() => learn.mutate()}>
            Check now
          </Button>
        )}
      </div>
      <SegmentedControl
        size="sm"
        value={status}
        onChange={setStatus}
        options={[
          { value: 'new', label: 'New' },
          { value: 'accepted', label: 'Turned into rules' },
          { value: 'dismissed', label: 'Dismissed' },
        ]}
      />
      <QueryState query={list}>
        {({ items }) =>
          items.length ? (
            <ul className="grid gap-3 xl:grid-cols-2">
              {items.map((s) => (
                <PatternCard key={s.id} s={s} canEdit={canEdit} />
              ))}
            </ul>
          ) : (
            <Card>
              <EmptyState
                icon={<Sparkles />}
                title={status === 'new' ? 'No new patterns' : status === 'accepted' ? 'No pattern was turned into a rule yet' : 'No dismissed patterns'}
                description={status === 'new' ? 'A pattern shows up when the same alerts fired together several times. If you already know such alerts, write the rule yourself.' : undefined}
                action={
                  status === 'new' && canEdit ? (
                    <ButtonLink to="/correlations/rules?new=set" variant="secondary">
                      Write a rule
                    </ButtonLink>
                  ) : undefined
                }
              />
            </Card>
          )
        }
      </QueryState>
    </div>
  );
}

function PatternCard({ s, canEdit }: { s: CorrelationSuggestion; canEdit: boolean }) {
  const invalidate = [['correlations']];
  const accept = useAction(() => correlationApi.accept(s.id, {}), { invalidate, success: (r) => `Rule “${r.name}” is on` });
  const dismiss = useAction(() => correlationApi.dismiss(s.id), { invalidate, success: 'Pattern dismissed' });
  const restore = useAction(() => correlationApi.restore(s.id), { invalidate });
  const always = s.first.times / Math.max(1, s.times) >= 0.6;
  return (
    <li className="flex flex-col gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
      <div className="text-[13px] text-zinc-300">
        Fired together <strong className="font-semibold text-zinc-50 tabular">{pluralize(s.times, 'time')}</strong> in {pluralize(s.days, 'day')}
        {s.secondsApart > 0 && <>, usually within {formatDuration(Math.max(1, Math.round(s.secondsApart)))}</>}
        {s.extraPages > 0 && (
          <>
            . One page each time would have saved <strong className="font-semibold text-emerald-300 tabular">{pluralize(s.extraPages, 'page')}</strong>
          </>
        )}
        .
      </div>
      <ul className="flex flex-col divide-y divide-zinc-800/60 rounded-lg border border-zinc-800 bg-zinc-950/40">
        {s.members.map((m) => (
          <li key={m.signature} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-[13px]">
            <span className="min-w-0 flex-1 basis-40 wrap-anywhere text-zinc-100">{m.label || m.signature}</span>
            {always && m.signature === s.first.signature && (
              <Badge tone="accent" title={`Came first ${s.first.times} of ${s.times} times`}>
                <Target className="size-3" /> Usually first
              </Badge>
            )}
            {m.serviceName && <span className="text-xs text-zinc-500">{m.serviceName}</span>}
          </li>
        ))}
      </ul>
      <div className="mt-auto flex flex-wrap items-center gap-2">
        <span className="mr-auto text-[11px] text-zinc-500">
          Last time <RelativeTime value={s.lastAt} />
        </span>
        {s.status === 'accepted' ? (
          <Link to={s.ruleId ? `/correlations/rules?edit=${s.ruleId}` : '/correlations/rules'} className="text-xs font-medium text-accent-300 hover:text-accent-200">
            See the rule
          </Link>
        ) : canEdit && s.status === 'dismissed' ? (
          <Button size="sm" variant="secondary" icon={<RotateCcw />} loading={restore.isPending} onClick={() => restore.mutate()}>
            Show again
          </Button>
        ) : canEdit ? (
          <>
            <Button size="sm" variant="ghost" loading={dismiss.isPending} disabled={accept.isPending} onClick={() => dismiss.mutate()}>
              Dismiss
            </Button>
            <Button size="sm" variant="primary" loading={accept.isPending} disabled={dismiss.isPending} onClick={() => accept.mutate()}>
              Page once for these
            </Button>
          </>
        ) : null}
      </div>
    </li>
  );
}
