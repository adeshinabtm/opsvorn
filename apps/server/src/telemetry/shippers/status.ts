// Runtime state of the shipper listeners (bind errors), reported by GET /telemetry/setup.
export type ShipperListenerId = 'syslog' | 'graphite';

const ERRORS = new Map<ShipperListenerId, Map<string, string>>();

/** Records (or clears, with null) a transport's error, e.g. "tcp: port 514 is already in use". */
export function setListenerError(id: ShipperListenerId, transport: string, message: string | null): void {
  let byTransport = ERRORS.get(id);
  if (!byTransport) ERRORS.set(id, (byTransport = new Map()));
  if (message) byTransport.set(transport, message);
  else byTransport.delete(transport);
}

export function clearListenerErrors(id: ShipperListenerId): void {
  ERRORS.delete(id);
}

/** All current errors of a listener joined into one line; null when it is healthy. */
export function listenerError(id: ShipperListenerId): string | null {
  const byTransport = ERRORS.get(id);
  if (!byTransport?.size) return null;
  return [...byTransport].map(([t, m]) => `${t}: ${m}`).join('; ');
}
