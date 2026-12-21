import { Flame } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { ButtonLink } from '../../components/ui';
import { useProfiledServices } from './api';

/** "Profiles" entry point for a service page; renders only when the service sent profiles. */
export function ServiceProfilesButton({ service, env, version, range }: { service: string; env?: string; version?: string; range: { from: number; to: number } }) {
  const services = useProfiledServices(range);
  const [params] = useSearchParams();
  const svc = services.data?.services.find((s) => s.service === service);
  if (!svc) return null;
  const qs = new URLSearchParams();
  for (const k of ['t', 'from', 'to']) {
    const v = params.get(k);
    if (v) qs.set(k, v);
  }
  qs.set('service', service);
  if (env && svc.envs.includes(env)) qs.set('env', env);
  if (version && svc.versions.some((v) => v.version === version)) qs.set('version', version);
  return (
    <ButtonLink size="sm" icon={<Flame />} to={`/profiling?${qs.toString()}`}>
      Profiles
    </ButtonLink>
  );
}
