// The built-in resource sources and overlays. Other areas register theirs with
// registerResourceSource and the overlay registers (docs/cloud-map.md); a source registered before
// this runs (a test double) keeps its place.
import {
  listHealthOverlaySources,
  listResourceSources,
  listSecurityOverlaySources,
  registerHealthOverlaySource,
  registerResourceSource,
  registerSecurityOverlaySource,
  type ResourceSource,
} from '../registry';
import { apmSource } from './apm';
import { awsSource } from './aws';
import { dbmSource, fixturesSource } from './basic';
import { hostsSource } from './hosts';
import { kubernetesHealthSource, kubernetesSource } from './kubernetes';
import { networkSource } from './network';
import { cspmSecurityOverlay, postureSource } from './posture';

export const BUILTIN_SOURCES: readonly ResourceSource[] = [fixturesSource, awsSource, postureSource, kubernetesSource, dbmSource, hostsSource, apmSource, networkSource];

let registered = false;

export function registerBuiltinSources(): void {
  if (registered) return;
  registered = true;
  const existing = new Set(listResourceSources().map((s) => s.id));
  for (const s of BUILTIN_SOURCES) if (!existing.has(s.id)) registerResourceSource(s);
  if (!listHealthOverlaySources().some((s) => s.id === kubernetesHealthSource.id)) registerHealthOverlaySource(kubernetesHealthSource);
  if (!listSecurityOverlaySources().some((s) => s.id === cspmSecurityOverlay.id)) registerSecurityOverlaySource(cspmSecurityOverlay);
}
