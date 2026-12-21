import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  DiffLine,
  FleetAgentDetail,
  FleetAgentList,
  FleetAlertRule,
  FleetConfigDetail,
  FleetConfigKind,
  FleetConfigState,
  FleetConfigSummary,
  FleetConfigVersion,
  FleetEvent,
  FleetHealth,
  FleetKind,
  FleetOverview,
  FleetRollout,
  FleetRolloutDetail,
  FleetRolloutPlan,
  FleetRolloutStatus,
  FleetRolloutStrategy,
  FleetRuleType,
  FleetSelector,
  FleetTargetVersion,
  FleetValidation,
} from '@shared/fleet';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export const KEY = 'fleet';

export type AgentFilters = {
  kind?: FleetKind;
  health?: FleetHealth;
  configState?: FleetConfigState;
  env?: string;
  q?: string;
  config?: string;
};

export const useFleetOverview = () => useQuery({ queryKey: [KEY, 'overview'], queryFn: () => http.get<FleetOverview>('/fleet/overview'), refetchInterval: 15_000 });

export const useFleetAgents = (f: AgentFilters = {}) =>
  useQuery({
    queryKey: [KEY, 'agents', f],
    queryFn: () => http.get<FleetAgentList>('/fleet/agents', f),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  });

export const useFleetAgent = (id: string | null | undefined) =>
  useQuery({ queryKey: [KEY, 'agent', id], queryFn: () => http.get<FleetAgentDetail>(`/fleet/agents/${id}`), enabled: Boolean(id), refetchInterval: 10_000 });

export const useFleetConfigs = () => useQuery({ queryKey: [KEY, 'configs'], queryFn: () => http.get<FleetConfigSummary[]>('/fleet/configs'), refetchInterval: 30_000 });

export const useFleetConfig = (id: string | undefined) =>
  useQuery({ queryKey: [KEY, 'config', id], queryFn: () => http.get<FleetConfigDetail>(`/fleet/configs/${id}`), enabled: Boolean(id), refetchInterval: 30_000 });

export const useConfigVersion = (id: string | undefined, version: number | null) =>
  useQuery({
    queryKey: [KEY, 'config', id, 'version', version],
    queryFn: () => http.get<FleetConfigVersion>(`/fleet/configs/${id}/versions/${version}`),
    enabled: Boolean(id && version),
    staleTime: Infinity,
  });

export interface ConfigDiff {
  from: number;
  to: number;
  lines: DiffLine[];
  variables: Array<{ name: string; before: string | null; after: string | null }>;
}

export const useConfigDiff = (id: string | undefined, from: number | null, to: number | null) =>
  useQuery({
    queryKey: [KEY, 'config', id, 'diff', from, to],
    queryFn: () => http.get<ConfigDiff>(`/fleet/configs/${id}/diff`, { from, to }),
    enabled: Boolean(id && from && to && from !== to),
    staleTime: Infinity,
  });

export const useFleetRollouts = (q: { status?: FleetRolloutStatus | 'active'; configId?: string; limit?: number } = {}) =>
  useQuery({
    queryKey: [KEY, 'rollouts', q],
    queryFn: () => http.get<FleetRollout[]>('/fleet/rollouts', { status: q.status, configId: q.configId, limit: q.limit ?? 200 }),
    placeholderData: keepPreviousData,
    refetchInterval: 10_000,
  });

export const useFleetRollout = (id: string | undefined) =>
  useQuery({
    queryKey: [KEY, 'rollout', id],
    queryFn: () => http.get<FleetRolloutDetail>(`/fleet/rollouts/${id}`),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data?.rollout.status === 'running' ? 3_000 : 15_000),
  });

export const useFleetRules = () => useQuery({ queryKey: [KEY, 'rules'], queryFn: () => http.get<FleetAlertRule[]>('/fleet/rules'), refetchInterval: 30_000 });

export const useFleetTargets = () => useQuery({ queryKey: [KEY, 'targets'], queryFn: () => http.get<FleetTargetVersion[]>('/fleet/targets'), refetchInterval: 60_000 });

export const useFleetEvents = (q: { agentId?: string; rolloutId?: string; limit?: number } = {}) =>
  useQuery({ queryKey: [KEY, 'events', q], queryFn: () => http.get<FleetEvent[]>('/fleet/events', { ...q, limit: q.limit ?? 100 }), refetchInterval: 15_000 });

export const validateConfig = (b: { kind: FleetConfigKind; body: string; variables: Record<string, string> }) => http.post<FleetValidation>('/fleet/configs/validate', b);

export interface ConfigPreview {
  text: string;
  hash: string;
  missing: string[];
  agent: { id: string; name: string } | null;
  validation: FleetValidation;
}

export const previewConfig = (id: string, b: { agentId?: string; body?: string; variables?: Record<string, string>; version?: number }) =>
  http.post<ConfigPreview>(`/fleet/configs/${id}/preview`, b);

export interface RolloutInput {
  name?: string;
  configId: string;
  version?: number;
  selector?: FleetSelector;
  strategy?: Partial<FleetRolloutStrategy>;
}

export const planRollout = (b: RolloutInput) => http.post<FleetRolloutPlan>('/fleet/rollouts/plan', b);

// ------------------------------------------------------------------ mutations

type Success<D, V> = string | ((data: D, vars: V) => string | undefined);

/** A fleet mutation that refreshes every fleet query on success. */
export function useFleetAction<V, D>(fn: (vars: V) => Promise<D>, success?: Success<D, V>, onSuccess?: (data: D, vars: V) => void) {
  return useAction<V, D>(fn, { invalidate: [[KEY]], success, onSuccess });
}

/**
 * Deletes an agent or configuration and refreshes the other fleet queries. The deleted item's own
 * queries are left alone: refetching them while its page closes would only get a 404.
 */
function useFleetDelete(scope: 'agent' | 'config', path: string, success: string, onSuccess?: () => void) {
  const qc = useQueryClient();
  return useAction<string, unknown>((id) => http.del(`${path}/${id}`), {
    success,
    onSuccess: (_d, id) => {
      void qc.invalidateQueries({ queryKey: [KEY], predicate: (q) => !(q.queryKey[1] === scope && q.queryKey[2] === id) });
      onSuccess?.();
    },
  });
}

export interface ConfigInput {
  name: string;
  description?: string;
  kind: FleetConfigKind;
  selector?: FleetSelector;
  variables?: Record<string, string>;
  priority?: number;
  body: string;
  message?: string;
}

export type SavedConfig = FleetConfigDetail & { validation: FleetValidation; newVersion?: number | null };

export const useCreateConfig = (onSuccess?: (d: SavedConfig) => void) =>
  useFleetAction((b: ConfigInput) => http.post<SavedConfig>('/fleet/configs', b), (d) => `Created ${d.config.name}`, onSuccess);

export const useUpdateConfig = (id: string, onSuccess?: (d: SavedConfig) => void) =>
  useFleetAction(
    (b: Partial<Omit<ConfigInput, 'kind'>>) => http.patch<SavedConfig>(`/fleet/configs/${id}`, b),
    (d) => (d.newVersion ? `Saved ${d.config.name} v${d.newVersion}` : `Saved ${d.config.name}`),
    onSuccess,
  );

export const useDeleteConfig = (onSuccess?: () => void) => useFleetDelete('config', '/fleet/configs', 'Configuration deleted', onSuccess);

export const useCreateRollout = (onSuccess?: (d: FleetRolloutDetail) => void) =>
  useFleetAction((b: RolloutInput) => http.post<FleetRolloutDetail>('/fleet/rollouts', b), (d) => `Started ${d.rollout.name}`, onSuccess);

export const useRolloutAction = () =>
  useFleetAction(
    (v: { id: string; action: 'pause' | 'resume' | 'rollback' }) => http.post<FleetRolloutDetail>(`/fleet/rollouts/${v.id}/${v.action}`),
    (_d, v) => ({ pause: 'Rollout paused', resume: 'Rollout resumed', rollback: 'Rolling back' })[v.action],
  );

export const useAssignConfig = () =>
  useFleetAction(
    (v: { agentId: string; configId: string | null; version?: number }) =>
      http.put<FleetAgentDetail>(`/fleet/agents/${v.agentId}/config`, { configId: v.configId, version: v.version }),
    (_d, v) => (v.configId ? 'Configuration assigned; the agent gets it on its next poll' : 'Opsvorn no longer manages its configuration'),
  );

export const useRestartAgent = () =>
  useFleetAction((id: string) => http.post<FleetAgentDetail>(`/fleet/agents/${id}/restart`), (d) => `${d.agent.name} restarts on its next poll`);

export const useResendConfig = () =>
  useFleetAction((id: string) => http.post<FleetAgentDetail>(`/fleet/agents/${id}/resend`), (d) => `${d.agent.name} gets its configuration again on its next poll`);

export const useUpdateAgentTags = () =>
  useFleetAction((v: { id: string; tags: Record<string, string> }) => http.patch<FleetAgentDetail>(`/fleet/agents/${v.id}`, { tags: v.tags }), 'Tags saved');

export const useRemoveAgent = (onSuccess?: () => void) => useFleetDelete('agent', '/fleet/agents', 'Removed from the inventory', onSuccess);

export const useDiscover = () =>
  useFleetAction(
    () => http.post<{ sdks: number; runners: number; shippers: number }>('/fleet/discover'),
    (r) => `Discovery found ${r.sdks} SDK service${r.sdks === 1 ? '' : 's'}, ${r.runners} runner${r.runners === 1 ? '' : 's'} and ${r.shippers} shipper${r.shippers === 1 ? '' : 's'}`,
  );

export interface RuleInput {
  name: string;
  type: FleetRuleType;
  selector?: FleetSelector;
  threshold?: number;
  action?: 'page' | 'notify';
  serviceId?: string | null;
  channelIds?: string[];
  severity?: FleetAlertRule['severity'];
  enabled?: boolean;
}

export const useSaveRule = (onSuccess?: (r: FleetAlertRule) => void) =>
  useFleetAction(
    (v: { id?: string; body: Partial<RuleInput> }) => (v.id ? http.patch<FleetAlertRule>(`/fleet/rules/${v.id}`, v.body) : http.post<FleetAlertRule>('/fleet/rules', v.body)),
    (r, v) => (v.id ? `Saved ${r.name}` : `Created ${r.name}`),
    onSuccess,
  );

export const useToggleRule = () =>
  useFleetAction((v: { id: string; enabled: boolean }) => http.patch<FleetAlertRule>(`/fleet/rules/${v.id}`, { enabled: v.enabled }), (r) => (r.enabled ? `${r.name} is on` : `${r.name} is off`));

export const useDeleteRule = () => useFleetAction((id: string) => http.del(`/fleet/rules/${id}`), 'Rule deleted');

export const useSetTarget = (onSuccess?: () => void) =>
  useFleetAction(
    (v: { key: string; version: string; notes?: string }) => http.put<FleetTargetVersion>(`/fleet/targets/${encodeURIComponent(v.key)}`, { version: v.version, notes: v.notes }),
    (t) => `Target for ${t.label} is ${t.version}`,
    onSuccess,
  );

export const useClearTarget = (onSuccess?: () => void) =>
  useFleetAction((key: string) => http.del(`/fleet/targets/${encodeURIComponent(key)}`), 'Upgrade target cleared', onSuccess);

