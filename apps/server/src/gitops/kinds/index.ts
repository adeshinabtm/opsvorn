import { allKinds } from '../registry';
import './oncall';
import './monitoring';
import './telemetry';

/** The built-in kinds register themselves on import; this makes the dependency explicit. */
export function ensureKinds() {
  return allKinds();
}
