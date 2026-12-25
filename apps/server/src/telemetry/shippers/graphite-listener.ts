// The Graphite plaintext listener (TCP and UDP on OPSVORN_GRAPHITE_PORT). Lines become gauges with
// usage source "graphite"; keys come from the listener or a `vgi_….` prefix on each line.
import type { Ctx } from '../../engine/context';
import { IntakeBatcher } from './batcher';
import type { GraphiteConfig } from './config';
import { type GraphiteTemplate, lineKey, parseGraphite, parseTemplates } from './graphite';
import { KeyGate } from './listener-auth';
import { SocketListener, type Transport } from './net-listener';
import { clearListenerErrors, setListenerError } from './status';

const WARN_EVERY_MS = 60_000;

export class GraphiteListener {
  readonly counters = { lines: 0, accepted: 0, invalid: 0, unauthorized: 0 };
  readonly batcher: IntakeBatcher;
  readonly gate: KeyGate;
  readonly sockets: SocketListener;
  readonly templates: GraphiteTemplate[];
  private readonly templateErrors: string[];
  private lastWarn = 0;

  constructor(
    private readonly ctx: Ctx,
    readonly config: GraphiteConfig,
  ) {
    const t = parseTemplates(config.templates);
    this.templates = t.templates;
    this.templateErrors = t.errors;
    this.batcher = new IntakeBatcher(ctx, { label: 'graphite' });
    this.gate = new KeyGate(ctx, config.host, config);
    this.sockets = new SocketListener(ctx, {
      id: 'graphite',
      host: config.host,
      tcpPort: config.port,
      udpPort: config.port,
      maxConnections: config.maxConnections,
      idleTimeoutMs: config.idleTimeoutMs,
      maxFrameBytes: config.maxLineBytes,
      framing: 'lines',
      batcher: this.batcher,
      splitDatagram: (text) => text.split('\n').filter((l) => l.trim() !== ''),
      onFrames: (frames, sender, transport, bytes) => this.handle(frames, sender, transport, bytes),
    });
  }

  get ports() {
    return this.sockets.ports;
  }

  async start(): Promise<void> {
    clearListenerErrors('graphite');
    await this.gate.verifyListenerKey('OPSVORN_GRAPHITE_INGEST_KEY');
    if (this.templateErrors.length) {
      setListenerError('graphite', 'templates', this.templateErrors.join('; '));
      for (const e of this.templateErrors) this.ctx.log.warn(`graphite: ${e}`);
    }
    await this.sockets.start();
    const { tcp, udp } = this.sockets.ports;
    this.ctx.log.info(
      `Graphite listening on ${this.config.host} (tcp ${tcp ?? '-'}, udp ${udp ?? '-'}; ${this.templates.length} templates; auth: ${this.gate.mode})`,
    );
  }

  async handle(lines: string[], sender: string, _transport: Transport, bytes: number, now = Date.now()): Promise<void> {
    let keyOk: ((key: string | null) => boolean) | undefined;
    if (this.gate.mode !== 'open') {
      const keys = new Set<string>();
      for (const l of lines) {
        const k = this.gate.keyFor(lineKey(l));
        if (typeof k === 'string' && k !== 'missing') keys.add(k);
      }
      const verdicts = await this.gate.checkAll(keys);
      keyOk = (key) => {
        const k = this.gate.keyFor(key);
        return typeof k === 'string' && k !== 'missing' && verdicts.get(k) === 'ok';
      };
    }
    const r = parseGraphite(lines, { templates: this.templates, now }, keyOk);
    this.counters.lines += lines.length;
    this.counters.accepted += r.samples.length;
    this.counters.invalid += r.invalid;
    if (r.unauthorized) {
      this.counters.unauthorized += r.unauthorized;
      if (now - this.lastWarn >= WARN_EVERY_MS) {
        this.lastWarn = now;
        this.ctx.log.warn(
          `graphite: dropped ${r.unauthorized} lines without a valid ingest key (from ${sender}); prefix paths with "<ingest key>." or set OPSVORN_GRAPHITE_INGEST_KEY`,
        );
      }
    }
    const total = r.samples.length + r.invalid + r.unauthorized;
    const accepted = total ? Math.round((bytes * (r.samples.length + r.invalid)) / total) : 0;
    if (r.samples.length || r.invalid) this.batcher.add('metrics', 'graphite', r.samples, accepted, r.invalid, r.errors);
  }

  async stop(): Promise<void> {
    await this.sockets.stop();
    await this.batcher.close();
  }
}
