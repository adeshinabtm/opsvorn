import { clsx } from 'clsx';
import { Check, PlugZap, Store } from 'lucide-react';
import { useEffect } from 'react';
import { useSearchParams } from 'react-router';
import { EmptyState, LoadingState, ErrorState } from '../../components/data';
import { ButtonLink } from '../../components/ui';
import { Field } from '../../components/form';
import { usePluginContributions } from './api';
import { SchemaFields, toFormValues } from './fields';
import { Callout } from './parts';

type Cfg = Record<string, unknown>;

/** The target editor of a 'plugin' monitor: pick a check type an installed plugin adds, then fill in its config. */
export function PluginCheckEditor({ config, onChange }: { config: Cfg; onChange: (c: Cfg) => void }) {
  const q = usePluginContributions();
  const [params] = useSearchParams();
  const pluginId = typeof config.pluginId === 'string' ? config.pluginId : '';
  const checkType = typeof config.checkType === 'string' ? config.checkType : '';
  // /monitors/new?type=plugin&plugin=<id>&check=<check type> preselects a check type (the plugin page links here).
  const wantPlugin = params.get('plugin');
  const wantCheck = params.get('check');
  const available = q.data?.checks;
  useEffect(() => {
    if (pluginId || !wantPlugin || !wantCheck || !available) return;
    if (available.some((c) => c.pluginId === wantPlugin && c.checkId === wantCheck)) onChange({ pluginId: wantPlugin, checkType: wantCheck });
  }, [available, wantPlugin, wantCheck, pluginId]);
  if (q.isLoading) return <LoadingState label="Loading plugin check types…" className="py-6" />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const checks = q.data?.checks ?? [];
  const current = checks.find((c) => c.pluginId === pluginId && c.checkId === checkType);
  const rest = Object.fromEntries(Object.entries(config).filter(([k]) => k !== 'pluginId' && k !== 'checkType'));

  if (!checks.length) {
    return (
      <EmptyState
        compact
        icon={<PlugZap />}
        title="No plugin adds a check type yet"
        description="Install a plugin with a check type, such as the JSON field check, then come back to monitor with it."
        action={
          <ButtonLink to="/plugins/marketplace" size="sm" icon={<Store />}>
            Browse plugins
          </ButtonLink>
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="plugin-check-editor">
      {pluginId && !current && (
        <Callout tone="warn" title="This check type is not available">
          {checkType || 'The check'} from {pluginId} is not installed, is disabled or is hidden from your teams. Pick another check type or enable the plugin.
        </Callout>
      )}
      <Field label="Check type" required>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup">
          {checks.map((c) => {
            const active = c.pluginId === pluginId && c.checkId === checkType;
            return (
              <button
                key={`${c.pluginId}/${c.checkId}`}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid="plugin-check-option"
                onClick={() => !active && onChange({ pluginId: c.pluginId, checkType: c.checkId })}
                className={clsx(
                  'flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors',
                  active ? 'border-accent-500/60 bg-accent-500/[0.08]' : 'border-zinc-800 bg-zinc-950/30 hover:border-zinc-700 hover:bg-zinc-900/60',
                )}
              >
                <span className={clsx('mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5', active ? 'bg-accent-500 text-white' : 'bg-violet-500/15 text-violet-300')}>
                  {active ? <Check /> : <PlugZap />}
                </span>
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium text-zinc-100">{c.name}</span>
                  <span className="block text-[11px] text-zinc-500">
                    {c.pluginName} {c.version}
                  </span>
                  {c.description && <span className="mt-1 block text-xs leading-snug text-zinc-400">{c.description}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </Field>
      {current && (
        <SchemaFields
          fields={current.fields}
          value={toFormValues(current.fields, rest)}
          onChange={(v) => onChange({ pluginId: current.pluginId, checkType: current.checkId, ...v })}
          editing
          empty="This check type needs no settings."
        />
      )}
    </div>
  );
}
