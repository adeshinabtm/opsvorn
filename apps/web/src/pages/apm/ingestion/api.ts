import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { SamplingOverview, SamplingPreview, SamplingRule, SamplingRuleInput, SamplingSettings } from '@shared/sampling';
import { http } from '../../../lib/api';

const enc = encodeURIComponent;

export type PreviewInput = SamplingRuleInput & { id?: string | null };

export const samplingApi = {
  overview: (q: { from: number; to: number }) => http.get<SamplingOverview>('/sampling/overview', { from: Math.round(q.from), to: Math.round(q.to) }),
  rules: () => http.get<SamplingRule[]>('/sampling/rules'),
  createRule: (body: SamplingRuleInput) => http.post<SamplingRule>('/sampling/rules', body),
  updateRule: (id: string, body: Partial<SamplingRuleInput>) => http.patch<SamplingRule>(`/sampling/rules/${enc(id)}`, body),
  deleteRule: (id: string) => http.del(`/sampling/rules/${enc(id)}`),
  preview: (body: PreviewInput) => http.post<SamplingPreview>('/sampling/rules/preview', body),
  settings: () => http.get<SamplingSettings>('/sampling/settings'),
  saveSettings: (body: { defaultTargetTps: number | null }) => http.put<SamplingSettings>('/sampling/settings', body),
};

/** Every sampling query starts with this key, so mutations can invalidate them all at once. */
export const SAMPLING_KEY = 'sampling';

export const useSamplingOverview = (q: { from: number; to: number }) =>
  useQuery({
    queryKey: [SAMPLING_KEY, 'overview', Math.round(q.from), Math.round(q.to)],
    queryFn: () => samplingApi.overview(q),
    placeholderData: keepPreviousData,
  });

export const useSamplingRules = () => useQuery({ queryKey: [SAMPLING_KEY, 'rules'], queryFn: samplingApi.rules });

export const useSamplingSettings = () => useQuery({ queryKey: [SAMPLING_KEY, 'settings'], queryFn: samplingApi.settings });

/** Services a rule being edited would affect; `input` is null while the rule is invalid. */
export const useSamplingPreview = (input: PreviewInput | null) =>
  useQuery({
    queryKey: [SAMPLING_KEY, 'preview', input],
    queryFn: () => samplingApi.preview(input!),
    enabled: input !== null,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    retry: false,
  });
