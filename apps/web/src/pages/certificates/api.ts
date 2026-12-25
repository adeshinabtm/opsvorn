import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CertChange,
  CertDomain,
  CertDomainInput,
  CertEndpointDetail,
  CertEndpointInput,
  CertImportResult,
  CertListResponse,
  CertSettings,
  CtListResponse,
  CtState,
} from '@shared/certs';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';

const KEY = 'certs';

export const useCertList = () => useQuery({ queryKey: [KEY, 'list'], queryFn: () => http.get<CertListResponse>('/certificates'), refetchInterval: 30_000 });

export const useCertEndpoint = (id: string | undefined) =>
  useQuery({ queryKey: [KEY, 'endpoint', id], queryFn: () => http.get<CertEndpointDetail>(`/certificates/${id}`), enabled: Boolean(id), refetchInterval: 30_000 });

export const useCertDomains = () =>
  useQuery({ queryKey: [KEY, 'domains'], queryFn: () => http.get<{ domains: CertDomain[] }>('/certificates/domains').then((r) => r.domains), refetchInterval: 60_000 });

export const useCtEntries = (q: { domainId?: string; state?: CtState }) =>
  useQuery({
    queryKey: [KEY, 'ct', q],
    queryFn: () => http.get<CtListResponse>('/certificates/ct', { domainId: q.domainId, state: q.state, limit: 1000 }),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });

export const CHANGE_RANGES = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, '90d': 90 * 86_400_000 } as const;
export type ChangeRange = keyof typeof CHANGE_RANGES;

export const useCertChanges = (q: { range?: ChangeRange; unexpected?: boolean; endpointId?: string; limit?: number }) =>
  useQuery({
    queryKey: [KEY, 'changes', q],
    queryFn: () =>
      http
        .get<{ changes: CertChange[] }>('/certificates/changes', {
          since: q.range ? Date.now() - CHANGE_RANGES[q.range] : undefined,
          unexpected: q.unexpected ? 1 : undefined,
          endpointId: q.endpointId,
          limit: q.limit ?? 500,
        })
        .then((r) => r.changes),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });

export const useCertSettings = () => useQuery({ queryKey: [KEY, 'settings'], queryFn: () => http.get<CertSettings>('/certificates/settings') });

// ------------------------------------------------------------------ mutations

type Success<D, V> = string | ((data: D, vars: V) => string | undefined);

/** A certificates mutation that refreshes every certificates query on success. */
function useCertAction<V, D>(fn: (vars: V) => Promise<D>, success?: Success<D, V>, onSuccess?: (data: D, vars: V) => void) {
  return useAction<V, D>(fn, { invalidate: [[KEY]], success, onSuccess });
}

export type CreateEndpointInput = CertEndpointInput & { scanNow?: boolean };

export const useCreateEndpoint = (onSuccess?: (d: CertEndpointDetail) => void) =>
  useCertAction((b: CreateEndpointInput) => http.post<CertEndpointDetail>('/certificates', b), undefined, onSuccess);

export const useImportEndpoints = (onSuccess?: (r: CertImportResult) => void) =>
  useCertAction((b: { text: string; serviceId?: string | null; locationId?: string | null; tags?: string[] }) => http.post<CertImportResult>('/certificates/import', b), undefined, onSuccess);

export const useScanEndpoints = () =>
  useCertAction(
    (ids?: string[]) => http.post<{ queued: number }>('/certificates/scan', ids ? { ids } : {}),
    (r) => (r.queued ? `Queued ${r.queued} endpoint${r.queued === 1 ? '' : 's'} for scanning` : 'Nothing to scan'),
  );

export interface DiscoveryResult {
  created: number;
  updated: number;
  orphaned: number;
  domainsCreated: number;
  domainsRemoved: number;
}

export const useDiscover = () =>
  useCertAction(
    () => http.post<DiscoveryResult>('/certificates/discover', {}),
    (r) => {
      const parts = [
        r.created && `${r.created} new endpoint${r.created === 1 ? '' : 's'}`,
        r.domainsCreated && `${r.domainsCreated} new domain${r.domainsCreated === 1 ? '' : 's'}`,
        r.orphaned && `${r.orphaned} orphaned`,
      ].filter(Boolean);
      return parts.length ? `Discovery found ${parts.join(', ')}` : 'Discovery found nothing new';
    },
  );

export type EndpointPatch = Partial<Pick<CertEndpointInput, 'label' | 'address' | 'locationId' | 'kind' | 'tags' | 'enabled' | 'serviceId'>>;

export const useUpdateEndpoint = (id: string, success?: string, onSuccess?: () => void) =>
  useCertAction((b: EndpointPatch) => http.patch<CertEndpointDetail>(`/certificates/${id}`, b), success, onSuccess);

export const useDeleteEndpoints = (onSuccess?: () => void) =>
  useCertAction(
    async (ids: string[]) => {
      for (const id of ids) await http.del(`/certificates/${id}`);
      return ids.length;
    },
    (n) => `Removed ${n} endpoint${n === 1 ? '' : 's'}`,
    onSuccess,
  );

/** Scans one endpoint now and stores the fresh detail straight into the cache. */
export function useScanEndpoint(id: string) {
  const qc = useQueryClient();
  return useCertAction(
    () => http.post<CertEndpointDetail>(`/certificates/${id}/scan`, {}),
    (d) => (d.endpoint.lastError ? undefined : `Scanned: grade ${d.endpoint.grade ?? '—'}`),
    (d) => {
      qc.setQueryData([KEY, 'endpoint', id], d);
      if (d.endpoint.lastError) toast.error(`Scan failed: ${d.endpoint.lastError}`);
    },
  );
}

export const useAddDomain = (onSuccess?: (d: CertDomain) => void) =>
  useCertAction((b: CertDomainInput) => http.post<CertDomain>('/certificates/domains', b), (d) => `Added ${d.domain}`, onSuccess);

export const useUpdateDomain = (onSuccess?: (d: CertDomain) => void) =>
  useCertAction(
    ({ id, ...b }: { id: string } & Partial<Omit<CertDomainInput, 'domain'>>) => http.patch<CertDomain>(`/certificates/domains/${id}`, b),
    (d) => `Saved ${d.domain}`,
    onSuccess,
  );

export const useDeleteDomain = (onSuccess?: () => void) =>
  useCertAction((d: Pick<CertDomain, 'id' | 'domain'>) => http.del(`/certificates/domains/${d.id}`), (_r, d) => `Removed ${d.domain}`, onSuccess);

export const useCheckDomain = () =>
  useCertAction(
    (id: string) => http.post<CertDomain>(`/certificates/domains/${id}/check`, {}),
    (d) => (d.lastError ? undefined : `Checked ${d.domain}`),
    (d) => {
      if (d.lastError) toast.error(`Lookup failed for ${d.domain}: ${d.lastError}`);
    },
  );

export const usePollCt = () =>
  useCertAction(
    (d: Pick<CertDomain, 'id' | 'domain'>) => http.post<{ found: number; added: number; open: number; baseline: boolean }>(`/certificates/domains/${d.id}/ct`, {}),
    (r, d) =>
      r.baseline
        ? `Recorded a baseline of ${r.found} certificate${r.found === 1 ? '' : 's'} for ${d.domain}`
        : `${d.domain}: ${r.added} new certificate${r.added === 1 ? '' : 's'}${r.open ? `, ${r.open} to review` : ''}`,
  );

export const useAllowIssuer = () =>
  useCertAction(
    ({ domainId, issuer }: { domainId: string; issuer: string }) => http.post<CertDomain>(`/certificates/domains/${domainId}/allow-issuer`, { issuer }),
    (d, v) => `${v.issuer} is now expected for ${d.domain}`,
  );

export const useAcknowledgeCt = (onSuccess?: () => void) =>
  useCertAction(
    (ids: string[]) => http.post<{ acknowledged: number }>('/certificates/ct/ack', { ids }),
    (r) => `Acknowledged ${r.acknowledged} certificate${r.acknowledged === 1 ? '' : 's'}`,
    onSuccess,
  );

export const useSaveCertSettings = (onSuccess?: (s: CertSettings) => void) =>
  useCertAction((b: Partial<CertSettings>) => http.put<CertSettings>('/certificates/settings', b), 'Certificate settings saved', onSuccess);
