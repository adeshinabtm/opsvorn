// Runs the Playwright bot worker (bot-worker.mjs) in a child process and calls its operations over IPC.
// One driver per run segment. A call that does not answer within its timeout (plus a grace period)
// means the browser hung: the worker is killed and the step fails.
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const workerPath = fileURLToPath(new URL('./bot-worker.mjs', import.meta.url));

/** What the interpreter needs from a browser; tests substitute a fake. */
export interface Driver {
  call<T = Record<string, unknown>>(op: string, args: Record<string, unknown>, timeoutMs: number): Promise<T>;
  close(): Promise<void>;
}

export interface BrowserOptions {
  executablePath?: string | null;
  viewport: { width: number; height: number };
  maxDownloadBytes: number;
}

const GRACE_MS = 5_000;

interface Pending {
  op: string;
  resolve(v: unknown): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
}

export class BrowserDriver implements Driver {
  readonly #opts: BrowserOptions;
  #child: ChildProcess | null = null;
  #pending = new Map<number, Pending>();
  #seq = 0;
  #stderr = '';
  #exited: Promise<void> | null = null;
  #dead = false;

  private constructor(opts: BrowserOptions) {
    this.#opts = opts;
  }

  /** Forks the worker and launches Chromium. */
  static async start(opts: BrowserOptions, launchTimeoutMs = 45_000): Promise<BrowserDriver> {
    const driver = new BrowserDriver(opts);
    driver.#spawn();
    try {
      await driver.call('launch', { executablePath: opts.executablePath ?? null, viewport: opts.viewport, maxDownload: opts.maxDownloadBytes }, launchTimeoutMs);
    } catch (err) {
      driver.kill();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(/executable|ENOENT|browserType\.launch/i.test(msg) ? `Could not start Chromium: ${msg}. Set VIGIL_BROWSER_PATH or run \`pnpm exec playwright install chromium\`.` : `Could not start the browser: ${msg}`);
    }
    return driver;
  }

  #spawn(): void {
    const child = fork(workerPath, [], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
    this.#child = child;
    child.stderr?.on('data', (d) => {
      if (this.#stderr.length < 4000) this.#stderr += String(d);
    });
    child.on('message', (msg: unknown) => {
      const m = msg as { id?: number; ok?: boolean; value?: unknown; error?: string };
      if (typeof m?.id !== 'number') return;
      const p = this.#pending.get(m.id);
      if (!p) return;
      this.#pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.value);
      else p.reject(new Error(m.error || `${p.op} failed`));
    });
    this.#exited = new Promise((resolve) => {
      child.on('exit', (code, sig) => {
        this.#dead = true;
        const why = this.#stderr.split('\n').find((l) => l.trim()) ?? '';
        this.#rejectAll(new Error(`The browser stopped (${sig ?? `exit ${code}`})${why ? `: ${why.slice(0, 300)}` : ''}`));
        resolve();
      });
    });
    child.on('error', (err) => this.#rejectAll(new Error(`Browser worker error: ${err.message}`)));
  }

  #rejectAll(err: Error): void {
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      this.#pending.delete(id);
      p.reject(err);
    }
  }

  get alive(): boolean {
    return !!this.#child && !this.#dead;
  }

  call<T = Record<string, unknown>>(op: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const child = this.#child;
    if (!child || this.#dead) return Promise.reject(new Error('The browser is not running'));
    const id = ++this.#seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return;
        reject(new Error(`The browser did not answer (${op}) within ${Math.round((timeoutMs + GRACE_MS) / 1000)} s and was restarted`));
        this.kill();
      }, timeoutMs + GRACE_MS);
      this.#pending.set(id, { op, resolve: resolve as (v: unknown) => void, reject, timer });
      child.send({ id, op, args: { ...args, timeout: timeoutMs } }, (err) => {
        if (!err) return;
        const p = this.#pending.get(id);
        if (!p) return;
        this.#pending.delete(id);
        clearTimeout(p.timer);
        reject(new Error(`Could not reach the browser: ${err.message}`));
      });
    });
  }

  /** Stops the worker now (Playwright's signal handlers take Chromium down with it). */
  kill(): void {
    const child = this.#child;
    if (!child || this.#dead) return;
    child.kill('SIGTERM');
    setTimeout(() => {
      if (!this.#dead) child.kill('SIGKILL');
    }, 2_000).unref();
  }

  /** Closes the browser gracefully, then makes sure the worker is gone. */
  async close(): Promise<void> {
    const child = this.#child;
    if (!child || this.#dead) return;
    try {
      child.send({ id: ++this.#seq, op: 'close', args: {} });
    } catch {
      /* already disconnected */
    }
    const exited = this.#exited ?? Promise.resolve();
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 3_000).unref());
    if ((await Promise.race([exited.then(() => 'exited' as const), timeout])) === 'timeout') {
      this.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3_000).unref())]);
    }
  }
}
