// Proxy faults: apply a rule to a fault-injection proxy listener for the step and remove it after.
// Inside the server the listener belongs to the proxy manager; on a runner the handler starts the
// route's listener on first use and keeps it up as a pass-through for the rest of the process.
import { faultSpec } from '../../shared/chaos';
import { createProxy, type FaultableProxy, type ProxyFaultType } from '../proxy-core';
import { type ActiveFault, type FaultEnv, FaultError } from './types';

export interface RouteSpec {
  id: string;
  name: string;
  protocol: 'http' | 'tcp';
  listenHost: string;
  listenPort: number;
  upstream: string;
}

const runnerProxies = new Map<string, { key: string; proxy: FaultableProxy }>();

/** Starts (or reuses) this process's listener for a route; reconfigures it when the route changed. */
export async function runnerProxy(route: RouteSpec): Promise<FaultableProxy> {
  const key = `${route.protocol}|${route.listenHost}|${route.listenPort}`;
  const current = runnerProxies.get(route.id);
  if (current?.key === key) {
    current.proxy.setUpstream(route.upstream);
    return current.proxy;
  }
  if (current) {
    runnerProxies.delete(route.id);
    await current.proxy.close();
  }
  const proxy = createProxy(route.protocol, route.upstream);
  await proxy.listen(route.listenPort, route.listenHost);
  runnerProxies.set(route.id, { key, proxy });
  return proxy;
}

/** Binds listeners for routes ahead of the first fault (for an agent module hook) and drops removed ones. */
export async function syncRunnerProxies(routes: RouteSpec[]): Promise<string[]> {
  const errors: string[] = [];
  const keep = new Set(routes.map((r) => r.id));
  for (const [id, entry] of [...runnerProxies]) {
    if (keep.has(id)) continue;
    runnerProxies.delete(id);
    await entry.proxy.close().catch(() => undefined);
  }
  for (const route of routes) {
    try {
      await runnerProxy(route);
    } catch (err) {
      errors.push(`${route.name}: ${(err as Error).message}`);
    }
  }
  return errors;
}

export async function closeRunnerProxies(): Promise<void> {
  const all = [...runnerProxies.values()];
  runnerProxies.clear();
  await Promise.all(all.map((e) => e.proxy.close().catch(() => undefined)));
}

export async function proxyFault(env: FaultEnv, fault: ProxyFaultType, params: Record<string, unknown>, route: RouteSpec): Promise<ActiveFault> {
  const proxy = env.bridge ? await env.bridge.proxy(route.id) : await runnerProxy(route);
  const wanted = fault.startsWith('tcp_') ? 'tcp' : 'http';
  if (proxy.protocol !== wanted) {
    throw new FaultError(`${faultSpec(fault)?.name ?? fault} needs a ${wanted.toUpperCase()} route; "${route.name}" is ${proxy.protocol.toUpperCase()}`);
  }
  const ruleId = `${env.runId}:${env.stepId}`;
  proxy.apply(ruleId, { type: fault, params });
  const id = `${env.stepId}:proxy:${route.id}`;
  const description = `${faultSpec(fault)?.name ?? fault} on proxy route "${route.name}" (${route.listenHost}:${proxy.port()} → ${route.upstream})`;
  env.journal({ id, kind: 'proxy', description, undo: { routeId: route.id }, status: 'applied' });
  let last: Record<string, unknown> = {};
  let reverted = false;
  return {
    stats: () => (last = proxy.stats(ruleId) ?? last),
    async revert() {
      if (reverted) return;
      reverted = true;
      last = proxy.stats(ruleId) ?? last;
      proxy.remove(ruleId);
      env.journal({ id, kind: 'proxy', description, undo: { routeId: route.id }, status: 'reverted', revertedAt: new Date().toISOString() });
    },
  };
}
