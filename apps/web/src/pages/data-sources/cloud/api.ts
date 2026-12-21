import { useQuery } from '@tanstack/react-query';
import type {
  CloudAccount,
  CloudAccountCheck,
  CloudAccountInput,
  CloudAccountProvider,
  CloudAccountUpdate,
  CloudPollResult,
} from '@shared/cloud';
import { http } from '../../../lib/api';

/** Cloud accounts shared by the AWS, Google Cloud and Azure pages. */
export const cloudApi = {
  accounts: (provider?: CloudAccountProvider) => http.get<CloudAccount[]>('/cloud/accounts', provider ? { provider } : undefined),
  account: (id: string) => http.get<CloudAccount>(`/cloud/accounts/${id}`),
  createAccount: (input: CloudAccountInput) => http.post<CloudAccount>('/cloud/accounts', input),
  updateAccount: (id: string, input: CloudAccountUpdate) => http.patch<CloudAccount>(`/cloud/accounts/${id}`, input),
  deleteAccount: (id: string) => http.del(`/cloud/accounts/${id}`),
  /** Checks settings and credentials without saving; `id` reuses a saved account's credentials. */
  testAccount: (input: Partial<CloudAccountInput> & { id?: string }) => http.post<CloudAccountCheck>('/cloud/accounts/test', input),
  pollNow: (id: string) => http.post<{ result: CloudPollResult; account: CloudAccount }>(`/cloud/accounts/${id}/poll`),
};

export const cloudAccountsKey = (provider?: CloudAccountProvider) => ['cloud-accounts', provider ?? 'all'] as const;

export const useCloudAccounts = (provider?: CloudAccountProvider) =>
  useQuery({
    queryKey: cloudAccountsKey(provider),
    queryFn: () => cloudApi.accounts(provider),
    refetchInterval: 30_000,
  });
