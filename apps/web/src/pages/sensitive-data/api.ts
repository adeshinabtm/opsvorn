// API client and queries for the sensitive data scanner.
import type { SdsFindingsSummary, SdsLibraryEntry, SdsRuleInfo, SdsRuleInput, SdsScanResult } from '@shared/pipelines';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { http } from '../../lib/api';

export const sdsApi = {
  library: () => http.get<SdsLibraryEntry[]>('/sensitive-data/library'),
  rules: () => http.get<SdsRuleInfo[]>('/sensitive-data/rules'),
  rule: (id: string) => http.get<SdsRuleInfo>(`/sensitive-data/rules/${id}`),
  create: (input: SdsRuleInput) => http.post<SdsRuleInfo>('/sensitive-data/rules', input),
  update: (id: string, input: Partial<SdsRuleInput>) => http.patch<SdsRuleInfo>(`/sensitive-data/rules/${id}`, input),
  remove: (id: string) => http.del<void>(`/sensitive-data/rules/${id}`),
  reorder: (ids: string[]) => http.post<SdsRuleInfo[]>('/sensitive-data/rules/reorder', { ids }),
  /** Runs a draft rule on a sample (admins only). */
  testRule: (text: string, rule: Partial<SdsRuleInput>) => http.post<SdsScanResult>('/sensitive-data/rules/test', { text, rule }),
  /** Runs saved rules (the enabled ones by default) on a sample. */
  scan: (text: string, ruleIds?: string[]) => http.post<SdsScanResult>('/sensitive-data/scan', { text, ruleIds }),
  findings: (from: number, to: number) => http.get<SdsFindingsSummary>('/sensitive-data/findings', { from, to }),
};

export const SDS_KEYS = {
  all: ['sensitive-data'] as const,
  rules: ['sensitive-data', 'rules'] as const,
  rule: (id: string) => ['sensitive-data', 'rules', id] as const,
  findings: ['sensitive-data', 'findings'] as const,
};

export const useSdsRules = () => useQuery({ queryKey: SDS_KEYS.rules, queryFn: sdsApi.rules, refetchInterval: 60_000 });

export const useSdsRule = (id: string) => useQuery({ queryKey: SDS_KEYS.rule(id), queryFn: () => sdsApi.rule(id) });

export const useSdsFindings = (from: number, to: number) =>
  useQuery({ queryKey: [...SDS_KEYS.findings, from, to], queryFn: () => sdsApi.findings(from, to), placeholderData: keepPreviousData });
