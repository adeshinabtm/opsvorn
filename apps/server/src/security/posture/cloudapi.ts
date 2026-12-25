// The pluggable cloud API transport the collectors read through.
//
// The base build ships no cloud SDKs: the integrator binds real clients with
// setPostureCloudApiFactory (reusing the aws / gcp-azure areas' SigV4 and OAuth clients), and tests
// and the demo bind the fixture-backed fake (fake.ts). Every call is read-only.
import type { Ctx } from '../../engine/context';
import type { OpenCloudAccount } from '../../telemetry/cloud/registry';

export interface CloudResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

export interface AwsRequest {
  method?: 'GET' | 'POST' | 'HEAD';
  /** Request path for REST services (S3 path-style `/{bucket}`, Lambda `/2015-03-31/functions/`…). */
  path?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  /** Form body for query-protocol services, JSON for JSON-1.1 services. */
  body?: string;
}

export interface AwsTransport {
  /** Signs (SigV4, `service` is the signing name) and sends one request to the regional endpoint. */
  call(service: string, region: string, req: AwsRequest, signal?: AbortSignal): Promise<CloudResponse>;
}

export interface HttpTransport {
  /** Authenticated GET/POST against an absolute Google or Azure Resource Manager URL. */
  fetch(url: string, init?: { method?: 'GET' | 'POST'; body?: string }, signal?: AbortSignal): Promise<CloudResponse>;
}

export interface PostureCloudApi {
  aws?: AwsTransport;
  gcp?: HttpTransport;
  azure?: HttpTransport;
}

export type PostureCloudApiFactory = (ctx: Ctx, account: OpenCloudAccount) => Promise<PostureCloudApi | null> | PostureCloudApi | null;

let factory: PostureCloudApiFactory | null = null;

/** Binds the transport used for cloud accounts (null unbinds). */
export function setPostureCloudApiFactory(f: PostureCloudApiFactory | null): void {
  factory = f;
}

export const postureCloudApiBound = (): boolean => factory !== null;

export async function openPostureCloudApi(ctx: Ctx, account: OpenCloudAccount): Promise<PostureCloudApi | null> {
  return factory ? await factory(ctx, account) : null;
}

// ------------------------------------------------------------------------------------ kubernetes

/** A raw Kubernetes object as returned by the API server (`kubectl get -o json`). */
export interface K8sObject {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: Array<{ kind?: string; name?: string; controller?: boolean }>;
    creationTimestamp?: string;
  };
  spec?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PostureKubernetesSource {
  /** Clusters that report to Opsvorn. */
  clusters(ctx: Ctx): Promise<Array<{ name: string; externalId?: string | null }>>;
  /** Current objects of a cluster: workloads, pods, namespaces, RBAC, service accounts, services, ingresses, network policies. */
  objects(ctx: Ctx, cluster: string, signal?: AbortSignal): Promise<K8sObject[]>;
}

let k8sSource: PostureKubernetesSource | null = null;

export function setPostureKubernetesSource(source: PostureKubernetesSource | null): void {
  k8sSource = source;
}

export const postureKubernetesSource = (): PostureKubernetesSource | null => k8sSource;

export class CloudApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}
