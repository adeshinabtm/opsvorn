import type { Urgency, UrgencyMode } from '../shared/paging';

export function effectiveUrgency(mode: UrgencyMode, severity: string, override?: Urgency): Urgency {
  if (override) return override;
  if (mode === 'severity') return severity === 'critical' || severity === 'high' ? 'high' : 'low';
  return mode === 'low' ? 'low' : 'high';
}
