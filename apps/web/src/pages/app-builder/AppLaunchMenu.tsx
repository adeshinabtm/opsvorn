// Mount points for other areas. The integrator wires these into the alert and incident pages and dashboards:
//   <AppLaunchMenu alertId={alert.id} />   <AppLaunchMenu incidentId={incident.id} />
//   <AppWidget appId="..." context={{ service: 'checkout' }} />
import type { AppDefinition } from '@shared/appbuilder';
import { useQuery } from '@tanstack/react-query';
import { Blocks, ChevronDown } from 'lucide-react';
import { useNavigate } from 'react-router';
import { ErrorState, LoadingState } from '../../components/data';
import { Menu } from '../../components/overlay';
import { Button } from '../../components/ui';
import { appsApi, useApp, useLaunchers, useProviders } from './api';
import { APP_ICONS } from './common';
import { AppView } from './runtime/Canvas';
import { useAppRuntime } from './runtime/useAppRuntime';

/** "Open in app": the apps whose launch rules match this alert or incident; renders nothing when none do. */
export function AppLaunchMenu({ alertId, incidentId }: { alertId?: number; incidentId?: string }) {
  const navigate = useNavigate();
  const launchers = useLaunchers({ alertId, incidentId });
  const items = launchers.data ?? [];
  if (!items.length) return null;
  return (
    <Menu
      width="w-72"
      header={<span className="text-[11px] text-zinc-500">Opens with this {alertId ? 'alert' : 'incident'} as context</span>}
      trigger={({ toggle }) => (
        <Button size="sm" icon={<Blocks />} onClick={toggle}>
          Open in app
          <ChevronDown className="size-3.5 text-zinc-500" />
        </Button>
      )}
      items={items.map((l) => {
        const Icon = APP_ICONS[l.icon] ?? Blocks;
        return { label: l.name, icon: <Icon />, hint: l.description.slice(0, 80) || undefined, onClick: () => void navigate(l.url) };
      })}
    />
  );
}

/**
 * A published app drawn inline (dashboards, service pages). `context` is what the app URL would carry:
 * alertId, incidentId, service and app params.
 */
export function AppWidget({ appId, context = {}, className }: { appId: string; context?: Record<string, string>; className?: string }) {
  const app = useApp(appId);
  const providers = useProviders();
  const key = JSON.stringify(context);
  const opened = useQuery({ queryKey: ['ab-context', appId, key], queryFn: () => appsApi.context(appId, context), staleTime: Infinity, retry: 1 });
  const def: AppDefinition | null = app.data?.published ?? null;
  const rt = useAppRuntime(def && opened.data && providers.data ? `${appId}:v${app.data?.publishedVersion}:${key}` : null, () =>
    def && opened.data && providers.data && app.data
      ? {
          def,
          providers: providers.data,
          env: {
            appId,
            appName: app.data.name,
            shownVersion: app.data.publishedVersion ?? 0,
            opened: opened.data,
            runContext: {
              ...(Number(context.alertId) > 0 ? { alertId: Number(context.alertId) } : {}),
              ...(context.incidentId ? { incidentId: context.incidentId } : {}),
              ...(context.service ? { service: context.service } : {}),
              params: Object.fromEntries(Object.entries(context).filter(([k]) => !['alertId', 'incidentId', 'service'].includes(k))),
            },
          },
        }
      : null,
  );
  if (app.error) return <ErrorState error={app.error} onRetry={() => void app.refetch()} />;
  if (app.data && !def) return <p className="p-4 text-xs text-zinc-500">“{app.data.name}” isn't published yet.</p>;
  if (!rt) return <LoadingState />;
  return <AppView rt={rt} className={className} />;
}
