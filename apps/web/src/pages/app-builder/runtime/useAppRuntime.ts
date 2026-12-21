import type { AppDefinition, ProviderInfo } from '@shared/appbuilder';
import { useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router';
import { AppRuntime, type RuntimeEnv } from './store';

export interface RuntimeSetup {
  def: AppDefinition;
  env: Omit<RuntimeEnv, 'navigate'>;
  providers: ProviderInfo[];
}

/**
 * One runtime per `key` (app, version and launch context); null until `setup` returns everything.
 * Providers are known before start() so it can tell reads (run on load) from actions.
 */
export function useAppRuntime(key: string | null, setup: () => RuntimeSetup | null): AppRuntime | null {
  const navigate = useNavigate();
  const nav = useRef(navigate);
  useEffect(() => {
    nav.current = navigate;
  }, [navigate]);
  const rt = useMemo(() => {
    if (!key) return null;
    const s = setup();
    if (!s) return null;
    const r = new AppRuntime(s.def, { ...s.env, navigate: (to) => void nav.current(to) });
    r.setProviders(s.providers);
    return r;
    // `setup` reads the values `key` is made from.
  }, [key]);
  useEffect(() => {
    if (!rt) return;
    rt.start();
    return () => rt.stop();
  }, [rt]);
  return rt;
}
