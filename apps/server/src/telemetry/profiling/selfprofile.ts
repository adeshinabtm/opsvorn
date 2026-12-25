// Opsvorn self-profiling (OPSVORN_SELF_PROFILE=1, off by default): every minute the server records a
// ~10 s CPU profile of itself with the V8 inspector (10 ms sampling interval) and stores it as
// service "opsvorn", so the profiler shows where Opsvorn spends its own CPU time.
import { Session } from 'node:inspector';
import os from 'node:os';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { SELF_SERVICE } from '../../shared/apm';
import { VERSION } from '../../version';
import type { TelemetryService } from '../runtime';
import { type CpuProfile, cpuProfileToUpload } from './cpuprofile';
import { writeProfiles } from './store';

export { SELF_SERVICE };

export interface SelfProfilerOptions {
  /** Time between the starts of two recordings. */
  intervalMs?: number;
  /** Length of one recording. */
  durationMs?: number;
  /** V8 sampling interval in microseconds. */
  samplingIntervalUs?: number;
  /** Delay before the first recording. */
  firstDelayMs?: number;
}

export interface SelfProfilerStats {
  profiles: number;
  failures: number;
  /** CPU time (ms) the last stop + conversion + write took: the profiler's own cost per minute. */
  lastCostMs: number | null;
  lastError: string | null;
}

export function selfProfilingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.OPSVORN_SELF_PROFILE?.trim() ?? '');
}

export function selfProfileEnv(env: NodeJS.ProcessEnv = process.env): string {
  return (env.OPSVORN_ENV ?? env.NODE_ENV ?? '').trim();
}

export class SelfProfiler implements TelemetryService {
  readonly name = 'self-profiler';
  readonly stats: SelfProfilerStats = { profiles: 0, failures: 0, lastCostMs: null, lastError: null };
  private session: Session | null = null;
  private timer: NodeJS.Timeout | null = null;
  private wake: (() => void) | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly intervalMs: number;
  private readonly durationMs: number;
  private readonly samplingIntervalUs: number;
  private readonly firstDelayMs: number;

  constructor(
    private readonly ctx: Pick<Ctx, 'db' | 'log'>,
    opts: SelfProfilerOptions = {},
  ) {
    this.durationMs = Math.max(50, opts.durationMs ?? 10_000);
    this.intervalMs = Math.max(this.durationMs + 50, opts.intervalMs ?? 60_000);
    this.samplingIntervalUs = Math.max(100, opts.samplingIntervalUs ?? 10_000);
    this.firstDelayMs = Math.max(0, opts.firstDelayMs ?? 5_000);
  }

  private post<T = unknown>(method: string, params?: object): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.session) return reject(new Error('inspector session closed'));
      this.session.post(method, params ?? {}, (err, result) => (err ? reject(err) : resolve(result as T)));
    });
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.session = new Session();
    this.session.connect();
    await this.post('Profiler.enable');
    await this.post('Profiler.setSamplingInterval', { interval: this.samplingIntervalUs });
    this.schedule(this.firstDelayMs);
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const started = Date.now();
      this.running = this.recordOnce()
        .catch((err: unknown) => {
          this.stats.failures++;
          this.stats.lastError = errorMessage(err);
          this.ctx.log.warn(`self-profiler: recording failed: ${errorMessage(err)}`);
        })
        .finally(() => {
          this.running = null;
          this.schedule(Math.max(0, this.intervalMs - (Date.now() - started)));
        });
    }, delay);
    this.timer.unref();
  }

  /** Records one profile and stores it. Resolves early (storing what was recorded) when stopped. */
  async recordOnce(): Promise<void> {
    const startMs = Date.now();
    await this.post('Profiler.start');
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, this.durationMs);
      t.unref();
      this.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
    this.wake = null;
    const cpu0 = process.cpuUsage();
    const { profile } = await this.post<{ profile: CpuProfile }>('Profiler.stop');
    const upload = cpuProfileToUpload(profile, startMs);
    await writeProfiles(this.ctx, upload, {
      service: SELF_SERVICE,
      env: selfProfileEnv(),
      version: VERSION,
      host: os.hostname(),
      runtime: 'node',
      source: 'self',
      startMs,
      durationMs: Math.max(1, Date.now() - startMs),
      tags: { 'process.pid': String(process.pid) },
    });
    const cpu = process.cpuUsage(cpu0);
    this.stats.lastCostMs = Math.round((cpu.user + cpu.system) / 100) / 10;
    this.stats.profiles++;
    this.stats.lastError = null;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.wake?.();
    await this.running?.catch(() => undefined);
    const session = this.session;
    this.session = null;
    if (session) {
      await new Promise<void>((resolve) => session.post('Profiler.disable', () => resolve()));
      session.disconnect();
    }
  }
}
