import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { AwsActivityResponse, AwsLambdaResponse, AwsNamespacesResponse, AwsRoleSetup, AwsSetupInfo } from '@shared/aws';
import { http } from '../../../../lib/api';

export const awsApi = {
  setup: () => http.get<AwsSetupInfo>('/aws/setup'),
  activity: (hours = 24) => http.get<AwsActivityResponse>('/aws/activity', { hours }),
  namespaces: (from: number, to: number) => http.get<AwsNamespacesResponse>('/aws/namespaces', { from, to }),
  lambda: (from: number, to: number) => http.get<AwsLambdaResponse>('/aws/lambda', { from, to }),
  roleSetup: (accountId: string) => http.get<AwsRoleSetup>(`/aws/accounts/${accountId}/role-setup`),
};

export const useAwsSetup = () => useQuery({ queryKey: ['aws', 'setup'], queryFn: awsApi.setup, staleTime: 5 * 60_000 });

export const useAwsActivity = (refetchInterval: number | false = 15_000) =>
  useQuery({ queryKey: ['aws', 'activity'], queryFn: () => awsApi.activity(24), refetchInterval });

export const useAwsNamespaces = (from: number, to: number) =>
  useQuery({
    queryKey: ['aws', 'namespaces', from, to],
    queryFn: () => awsApi.namespaces(from, to),
    placeholderData: keepPreviousData,
  });

export const useAwsLambda = (from: number, to: number) =>
  useQuery({
    queryKey: ['aws', 'lambda', from, to],
    queryFn: () => awsApi.lambda(from, to),
    placeholderData: keepPreviousData,
  });

export const useAwsRoleSetup = (accountId: string | null) =>
  useQuery({ queryKey: ['aws', 'role-setup', accountId], queryFn: () => awsApi.roleSetup(accountId!), enabled: Boolean(accountId) });
