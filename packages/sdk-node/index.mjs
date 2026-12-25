// ES module entry point: the same SDK instance as `require('@opsvorn/sdk-node')`.
import sdk from './index.js';

export const {
  init,
  trace,
  startSpan,
  activeSpan,
  withSpan,
  inject,
  extract,
  recordException,
  flush,
  shutdown,
  getTracer,
  remoteConfig,
  onRemoteConfig,
  toggle,
  metrics,
  SpanKind,
  SpanStatusCode,
  version,
} = sdk;

export default sdk;
