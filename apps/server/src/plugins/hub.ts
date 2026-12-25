// The process-wide view of loaded plugins. Notification providers (notify/providers.ts) and check
// runners (checks/index.ts) are looked up without a Ctx, so every plugin manager (one per running
// Opsvorn app, usually one per process) joins this hub, and calls go to the newest manager that has
// the plugin enabled. Type-only imports: checks/index.ts loads this module.
import type { RunOutcome } from '../checks/index';
import type { OutMessage } from '../notify/messages';
import type { ProviderInfo } from '../shared/types';
import type { ObjectSchema } from './jsonschema';

export const NOTIFIER_PREFIX = 'plugin:';
export const notifierType = (pluginId: string, notifierId: string) => `${NOTIFIER_PREFIX}${pluginId}:${notifierId}`;

export function parseNotifierType(type: string): { pluginId: string; notifierId: string } | null {
  if (!type.startsWith(NOTIFIER_PREFIX)) return null;
  const rest = type.slice(NOTIFIER_PREFIX.length);
  const i = rest.lastIndexOf(':');
  return i > 0 ? { pluginId: rest.slice(0, i), notifierId: rest.slice(i + 1) } : null;
}

export interface HubNotifier {
  type: string;
  pluginId: string;
  notifierId: string;
  info: ProviderInfo;
}

export interface HubCheck {
  pluginId: string;
  pluginName: string;
  version: string;
  checkId: string;
  name: string;
  description: string;
  config: ObjectSchema;
  timeoutMs: number;
}

export interface HubAction {
  /** Workflow action type: plugin.<plugin id>.<action id>. */
  type: string;
  pluginId: string;
  pluginName: string;
  actionId: string;
  name: string;
  description: string;
  input: ObjectSchema;
  output: string[];
  dangerous: boolean;
}

export interface HubPanel {
  /** Component type: plugin.<plugin id>.<panel id>. */
  type: string;
  pluginId: string;
  pluginName: string;
  panelId: string;
  title: string;
  description: string;
  height: number;
  placement: Array<'plugin' | 'dashboard'>;
}

export interface ActionRunOptions {
  timeoutMs: number;
  /** The workflow run (or app) that called the action, passed to the plugin as ctx.run. */
  run?: Record<string, unknown>;
}

export interface HubMember {
  readonly seq: number;
  /** Whether the plugin is installed and enabled here. */
  has(pluginId: string): boolean;
  notifiers(): HubNotifier[];
  checks(): HubCheck[];
  actions(): HubAction[];
  panels(): HubPanel[];
  runCheck(pluginId: string, checkId: string, config: Record<string, unknown>, timeoutMs: number): Promise<RunOutcome>;
  sendNotification(pluginId: string, notifierId: string, config: Record<string, unknown>, msg: OutMessage): Promise<void>;
  runAction(pluginId: string, actionId: string, input: Record<string, unknown>, opts: ActionRunOptions): Promise<unknown>;
  /** A signed, expiring URL of a panel page (relative to the server root). */
  panelUrl(pluginId: string, panelId: string): string | null;
}

const members = new Set<HubMember>();
const listeners = new Set<() => void>();
let nextSeq = 1;

export const hubSeq = () => nextSeq++;

export function joinHub(m: HubMember): void {
  members.add(m);
}

export function leaveHub(m: HubMember): void {
  members.delete(m);
}

/** Calls `fn` whenever the set of loaded plugins or their contributions changes; returns an unsubscribe function. */
export function onHubChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emitHubChange(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // a listener's failure must not stop the others
    }
  }
}

/** Members, oldest first (later entries win when merged into maps). */
export const hubMembers = () => [...members].sort((a, b) => a.seq - b.seq);

export function memberFor(pluginId: string): HubMember | null {
  return [...members].sort((a, b) => b.seq - a.seq).find((m) => m.has(pluginId)) ?? null;
}

export const hubActive = () => members.size > 0;

/** Every plugin check type enabled anywhere (the newest manager wins). */
export function hubChecks(): HubCheck[] {
  const out = new Map<string, HubCheck>();
  for (const m of hubMembers()) for (const c of m.checks()) out.set(`${c.pluginId}\0${c.checkId}`, c);
  return [...out.values()];
}

/** Every plugin action enabled anywhere (the newest manager wins). */
export function hubActions(): HubAction[] {
  const out = new Map<string, HubAction>();
  for (const m of hubMembers()) for (const a of m.actions()) out.set(a.type, a);
  return [...out.values()];
}

export function hubPanels(): HubPanel[] {
  const out = new Map<string, HubPanel>();
  for (const m of hubMembers()) for (const p of m.panels()) out.set(p.type, p);
  return [...out.values()];
}

export function hubCheck(pluginId: string, checkId: string): HubCheck | null {
  const m = memberFor(pluginId);
  return m?.checks().find((c) => c.pluginId === pluginId && c.checkId === checkId) ?? null;
}
