// Built-in posture fixtures: realistic cloud estates served through the in-memory fakes. Posture accounts
// with `fixture` set are scanned from these instead of a cloud API (the demo seed and tests use them),
// so the whole pipeline runs without credentials or network access.

import type { PostureProvider } from '../../../shared/posture';
import type { PostureCloudApi, PostureKubernetesSource } from '../cloudapi';
import { fakeAwsTransport, fakeAzureTransport, fakeGcpTransport, fakeKubernetesSource, type FakeOptions } from '../fake';
import { AWS_FIXTURE_ACCOUNT, AWS_FIXTURE_REGIONS, awsFixture } from './aws';
import { AZURE_FIXTURE_SUBSCRIPTION, azureFixture } from './azure';
import { GCP_FIXTURE_PROJECT, gcpFixture } from './gcp';
import { K8S_FIXTURE_CLUSTER, k8sFixture } from './k8s';

export { awsFixture, azureFixture, gcpFixture, k8sFixture };
export { AWS_FIXTURE_ACCOUNT, AWS_FIXTURE_REGIONS, AZURE_FIXTURE_SUBSCRIPTION, GCP_FIXTURE_PROJECT, K8S_FIXTURE_CLUSTER };

export interface PostureFixture {
  /** Stored in posture_accounts.fixture. */
  name: string;
  provider: PostureProvider;
  /** Account display name. */
  label: string;
  /** Account id, project id, subscription id or cluster name. */
  externalId: string;
}

export const POSTURE_FIXTURES: PostureFixture[] = [
  { name: 'aws:acme-prod', provider: 'aws', label: 'acme-prod', externalId: AWS_FIXTURE_ACCOUNT },
  { name: 'gcp:acme-analytics', provider: 'gcp', label: 'acme-analytics', externalId: GCP_FIXTURE_PROJECT },
  { name: 'azure:acme-corp', provider: 'azure', label: 'acme-corp', externalId: AZURE_FIXTURE_SUBSCRIPTION },
  { name: 'k8s:prod-eks', provider: 'kubernetes', label: K8S_FIXTURE_CLUSTER, externalId: K8S_FIXTURE_CLUSTER },
];

export interface FixtureCloudApi {
  fixture: PostureFixture;
  api: PostureCloudApi;
  /** Kubernetes fixtures: the source and the cluster to read. */
  kubernetes?: { source: PostureKubernetesSource; cluster: string };
  regions?: string[];
  projects?: string[];
  subscriptionId?: string;
}

/** The fake transports serving a built-in fixture, or null for an unknown fixture name. */
export function fixtureCloudApi(name: string, now: number, opts: FakeOptions = {}): FixtureCloudApi | null {
  const fixture = POSTURE_FIXTURES.find((f) => f.name === name);
  if (!fixture) return null;
  switch (fixture.provider) {
    case 'aws':
      return { fixture, api: { aws: fakeAwsTransport(awsFixture(now), opts) }, regions: AWS_FIXTURE_REGIONS };
    case 'gcp':
      return { fixture, api: { gcp: fakeGcpTransport(gcpFixture(now), opts) }, projects: [GCP_FIXTURE_PROJECT] };
    case 'azure':
      return { fixture, api: { azure: fakeAzureTransport(azureFixture(), opts) }, subscriptionId: AZURE_FIXTURE_SUBSCRIPTION };
    case 'kubernetes':
      return { fixture, api: {}, kubernetes: { source: fakeKubernetesSource({ [K8S_FIXTURE_CLUSTER]: k8sFixture(now) }), cluster: K8S_FIXTURE_CLUSTER } };
  }
}
