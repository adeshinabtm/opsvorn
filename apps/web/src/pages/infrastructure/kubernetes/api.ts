// API client and TanStack Query hooks for the Kubernetes views (/api/v1/kubernetes/...).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  K8sClustersResponse,
  K8sDeletedFilter,
  K8sHealth,
  K8sKind,
  K8sListResponse,
  K8sNamespacesResponse,
  K8sObjectDetail,
  K8sProblemsResponse,
  K8sSort,
} from '@shared/kubernetes';
import { ApiError, http } from '../../../lib/api';
import { useAction } from '../../../lib/hooks';

/** Inventory views refresh this often (the node collector reports every 30 seconds). */
export const K8S_REFRESH_MS = 30_000;

export interface K8sListParams {
  cluster?: string | null;
  kinds: K8sKind[];
  namespace?: string | null;
  node?: string | null;
  workload?: string | null;
  q?: string | null;
  status?: string[];
  health?: K8sHealth[];
  deleted?: K8sDeletedFilter;
  sort?: K8sSort;
  order?: 'asc' | 'desc';
  limit?: number;
  cursor?: string | null;
}

export interface K8sLocator {
  cluster: string;
  kind: K8sKind;
  namespace: string;
  name: string;
}

export const k8sApi = {
  clusters: () => http.get<K8sClustersResponse>('/kubernetes/clusters'),
  objects: (p: K8sListParams) =>
    http.get<K8sListResponse>('/kubernetes/objects', {
      cluster: p.cluster,
      kind: p.kinds.join(','),
      namespace: p.namespace,
      node: p.node,
      workload: p.workload,
      q: p.q,
      status: p.status?.join(','),
      health: p.health?.join(','),
      deleted: p.deleted,
      sort: p.sort,
      order: p.order,
      limit: p.limit,
      cursor: p.cursor,
    }),
  object: (l: K8sLocator) => http.get<K8sObjectDetail>('/kubernetes/object', { cluster: l.cluster, kind: l.kind, namespace: l.namespace, name: l.name }),
  problems: (cluster?: string | null) => http.get<K8sProblemsResponse>('/kubernetes/problems', { cluster }),
  namespaces: (cluster?: string | null) => http.get<K8sNamespacesResponse>('/kubernetes/namespaces', { cluster }),
  deleteCluster: (name: string) => http.del(`/kubernetes/clusters/${encodeURIComponent(name)}`),
};

export function useK8sClusters() {
  return useQuery({ queryKey: ['kubernetes', 'clusters'], queryFn: k8sApi.clusters, refetchInterval: K8S_REFRESH_MS, retry: false });
}

export function useK8sObjects(params: K8sListParams, enabled = true) {
  return useQuery({
    queryKey: ['kubernetes', 'objects', params],
    queryFn: () => k8sApi.objects(params),
    placeholderData: keepPreviousData,
    refetchInterval: K8S_REFRESH_MS,
    retry: false,
    enabled,
  });
}

export function useK8sObject(locator: K8sLocator | null) {
  return useQuery({
    queryKey: ['kubernetes', 'object', locator],
    queryFn: () => k8sApi.object(locator!),
    enabled: locator !== null,
    refetchInterval: K8S_REFRESH_MS,
    retry: (count, err) => count < 2 && !(err instanceof ApiError && err.status === 404),
  });
}

export function useK8sProblems(cluster?: string | null) {
  return useQuery({ queryKey: ['kubernetes', 'problems', cluster ?? null], queryFn: () => k8sApi.problems(cluster), refetchInterval: K8S_REFRESH_MS, retry: false });
}

export function useK8sNamespaces(cluster?: string | null, enabled = true) {
  return useQuery({
    queryKey: ['kubernetes', 'namespaces', cluster ?? null],
    queryFn: () => k8sApi.namespaces(cluster),
    refetchInterval: K8S_REFRESH_MS,
    retry: false,
    enabled,
  });
}

export function useDeleteCluster(onDone?: () => void) {
  return useAction((name: string) => k8sApi.deleteCluster(name), {
    invalidate: [['kubernetes'], ['infrastructure']],
    success: (_d, name) => `Cluster ${name} removed`,
    onSuccess: () => onDone?.(),
  });
}
