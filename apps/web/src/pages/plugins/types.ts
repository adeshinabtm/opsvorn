// Wire types of the plugin API (/api/v1/plugins). They mirror apps/server/src/plugins/{manager,registry,
// manifest,results,hub}.ts, which the web app cannot import (those modules use Node and the database).
import type { ProviderField, ProviderInfo, TestOutcome } from '../../lib/types';

export type PluginStatus = 'running' | 'ready' | 'disabled' | 'error' | 'backoff' | 'killswitch' | 'needs-config' | 'loading';
export type AutoUpdate = 'off' | 'patch' | 'minor' | 'major';
export const AUTO_UPDATE: AutoUpdate[] = ['off', 'patch', 'minor', 'major'];
export type SignatureStatus = 'unsigned' | 'trusted' | 'untrusted' | 'invalid';

export interface PluginSource {
  kind: 'upload' | 'url' | 'registry' | 'dev';
  url?: string;
  registry?: string;
  folder?: string;
}

export interface PermissionLine {
  kind: 'network' | 'secret' | 'storage' | 'metrics';
  value: string;
  text: string;
}

export interface ContributionLine {
  kind: 'check' | 'notifier' | 'datasource' | 'panel' | 'action' | 'pack';
  id: string;
  name: string;
  text: string;
}

export interface Permissions {
  network: string[];
  secrets: string[];
  storage: boolean;
  metrics: boolean;
}

/** A settings or config field: the notification provider shape, plus secret fields. */
export interface FieldInfo extends ProviderField {
  secret?: boolean;
  /** Boolean fields: the value that applies when none is set. */
  default?: boolean;
}

export interface PluginSummary {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage: string | null;
  categories: string[];
  enabled: boolean;
  status: PluginStatus;
  statusText: string;
  icon: string | null;
  contributions: ContributionLine[];
  permissions: PermissionLine[];
  signature: { status: string; publisher?: string; keyId?: string };
  source: PluginSource;
  teams: string[];
  autoUpdate: AutoUpdate;
  lastError: string | null;
  lastErrorAt: string | null;
  installedAt: string;
  updatedAt: string;
  usage24h: { calls: number; errors: number; avgMs: number };
  needsConfig: string | null;
  compatible: boolean;
  opsvorn: string;
}

export interface SandboxStats {
  state: 'idle' | 'starting' | 'ready' | 'backoff' | 'stopped';
  startedAt: number | null;
  restarts: number;
  crashes: number;
  inFlight: number;
  lastError: string | null;
  retryAt: number | null;
}

export interface PluginVersion {
  version: string;
  sha256: string;
  size: number;
  installedAt: string;
  signature: { status?: string; publisher?: string; keyId?: string };
  source: PluginSource;
  active: boolean;
  compatible: boolean;
  requested: Permissions | null;
  addedPermissions: PermissionLine[];
}

export interface PluginCheckInfo {
  id: string;
  name: string;
  description: string;
  fields: FieldInfo[];
  timeoutMs: number;
}

export interface PluginDatasourceInfo {
  id: string;
  name: string;
  description: string;
  returns: string;
  fields: FieldInfo[];
}

export interface PluginPanelInfo {
  id: string;
  title: string;
  description: string;
  height: number;
  placement: string[];
  url: string | null;
}

export interface PluginActionInfo {
  id: string;
  type: string;
  name: string;
  description: string;
  dangerous: boolean;
  output: string[];
  fields: FieldInfo[];
}

export interface PluginDetail extends PluginSummary {
  manifest: Record<string, unknown> & { license?: string | null; repository?: string | null; keywords?: string[]; entry?: string };
  readme: string | null;
  settings: { values: Record<string, unknown>; fields: FieldInfo[] };
  secrets: Array<{ name: string; description: string; set: boolean }>;
  versions: PluginVersion[];
  usage: UsageRow[];
  checks: PluginCheckInfo[];
  notifiers: Array<{ id: string; name: string; description: string; type: string }>;
  datasources: PluginDatasourceInfo[];
  panels: PluginPanelInfo[];
  actions: PluginActionInfo[];
  packs: string[];
  usedBy: { monitors: Array<{ id: string; name: string }>; channels: Array<{ id: string; name: string }> };
  sandbox: SandboxStats | null;
  loadError: string | null;
  approved: Permissions;
}

export interface PluginList {
  plugins: PluginSummary[];
  killSwitch: boolean;
  devMode: boolean;
  opsvornVersion: string;
}

export interface SignatureCheck {
  status: SignatureStatus;
  keyId?: string;
  publicKey?: string;
  publisher?: string;
  error?: string;
}

export interface PluginReview {
  token: string;
  source: PluginSource;
  sha256: string;
  size: number;
  manifest: {
    id: string;
    name: string;
    version: string;
    description: string;
    author: string;
    homepage: string | null;
    repository: string | null;
    license: string | null;
    categories: string[];
    keywords: string[];
    opsvorn: string;
    icon: string | null;
  };
  contributions: ContributionLine[];
  permissions: PermissionLine[];
  requested: Permissions;
  signature: SignatureCheck;
  compatible: boolean;
  opsvornVersion: string;
  installed: { version: string; enabled: boolean } | null;
  upgrade: { from: string; to: string; kind: 'major' | 'minor' | 'patch' | 'none' | 'downgrade'; addedPermissions: PermissionLine[] } | null;
  packs: Array<{ id: string; name: string; version: string; ok: boolean; errors: string[]; warnings: string[] }>;
  blockers: string[];
  warnings: string[];
  needsTrust: boolean;
  canInstall: boolean;
}

export interface InstallResult {
  plugin: PluginSummary;
  upgraded: boolean;
  from: string | null;
  loadError: string | null;
}

export interface RegistryVersion {
  version: string;
  url: string;
  sha256: string;
  size: number | null;
  opsvorn: string;
  compatible: boolean;
  publishedAt: string | null;
  permissions: PermissionLine[] | null;
}

export interface MarketplaceItem {
  id: string;
  name: string;
  description: string;
  author: string;
  categories: string[];
  keywords: string[];
  homepage: string | null;
  icon: string | null;
  versions: RegistryVersion[];
  registry: { id: string; name: string };
  latest: RegistryVersion;
  installed: { version: string; enabled: boolean } | null;
  updateAvailable: boolean;
}

export interface Marketplace {
  items: MarketplaceItem[];
  categories: string[];
  registries: Array<{ id: string; name: string; url: string; count: number; error: string | null; warnings: string[] }>;
}

export interface RegistryRef {
  id: string;
  name: string;
  url: string;
}

export interface TrustedKey {
  id: string;
  name: string;
  publicKey: string;
}

export interface PluginsConfig {
  allowUnsigned: boolean;
  trustedKeys: TrustedKey[];
  privateHosts: string[];
}

export interface PluginsConfigResponse {
  config: PluginsConfig;
  registries: RegistryRef[];
  killSwitch: boolean;
  devDir: string | null;
  opsvornVersion: string;
}

export interface DevPlugin {
  folder: string;
  id: string | null;
  name: string | null;
  version: string | null;
  error: string | null;
  installed: boolean;
}

export interface PluginLog {
  id: number;
  level: 'debug' | 'info' | 'warn' | 'error' | string;
  message: string;
  attrs: Record<string, unknown> | null;
  instance: string;
  at: string;
}

export interface UsageRow {
  contribution: string;
  calls: number;
  errors: number;
  avgMs: number;
}

export interface PluginUsage {
  hours: number;
  series: Array<{ hour: string; calls: number; errors: number; avgMs: number }>;
  byContribution: UsageRow[];
}

export type DatasourceResult =
  | { kind: 'series'; series: Array<{ name: string; tags: Record<string, string>; points: Array<[number, number | null]> }> }
  | { kind: 'table'; columns: Array<{ name: string; type: 'string' | 'number' | 'boolean' | 'time' }>; rows: Array<Array<string | number | boolean | null>> };

export interface Contributions {
  checks: Array<{ pluginId: string; pluginName: string; version: string; checkId: string; name: string; description: string; timeoutMs: number; fields: FieldInfo[] }>;
  notifiers: Array<{ type: string; pluginId: string; notifierId: string; info: ProviderInfo }>;
  datasources: Array<{ key: string; pluginId: string; pluginName: string; datasourceId: string; name: string; description: string; returns: string; fields: FieldInfo[] }>;
  panels: Array<{ type: string; pluginId: string; pluginName: string; panelId: string; title: string; description: string; height: number; placement: string[]; url: string | null; settings: Record<string, unknown> }>;
  actions: Array<{ type: string; pluginId: string; pluginName: string; actionId: string; name: string; description: string; output: string[]; dangerous: boolean }>;
}

export type CheckTestOutcome = Omit<TestOutcome, 'screenshot'> & { screenshot?: string | null };
