// The runner's side of runner/calls.ts: does what the server asks for and posts the answer.
import { runCheck } from '../checks';
import { errorMessage, sleep } from '../lib/util';
import { scanEndpoint } from '../telemetry/certs/scanner';
import { withReadOnly, WarehouseConnectError } from '../telemetry/dataobs/connect';
import { DBM_READS } from '../telemetry/dbm/remote';
import { PgSource } from '../telemetry/dbm/source';
import { probeAgent, readDevice, testAgent, type AgentProbe } from '../telemetry/network/read';
import { describeSnmpError, SnmpClient } from '../telemetry/network/snmp';
import { runTraceroute } from '../telemetry/network/traceroute';
import type { CallKind, Calls, RunnerCall } from './call-types';

/** Calls answered at the same time; they mostly wait for the network. */
const MAX_CALLS = 20;
/** Database connections nobody asked for in this long are closed. */
const IDLE_MS = 3 * 60_000;
const SCAN_AT_ONCE = 32;

type Handlers = { [K in CallKind]: (input: Calls[K]['input']) => Promise<Calls[K]['output']> };

export interface CallAnswer {
  id: string;
  result?: unknown;
  error?: string;
}

export interface CallRunnerOptions {
  browserPath?: string;
  /** Sends an answer; throws when the server can't take it now, or refuses it (`refused`). */
  send(answer: CallAnswer): Promise<void>;
  log(message: string): void;
}

/** The server refuses the answer itself (too large, malformed), so sending it again is pointless. */
export class AnswerRefused extends Error {}

export class CallRunner {
  private running = 0;
  private sources = new Map<string, { source: PgSource; used: number }>();
  private readonly sweeper = setInterval(() => void this.closeSources(Date.now() - IDLE_MS), 60_000);

  constructor(private readonly opts: CallRunnerOptions) {
    this.sweeper.unref();
  }

  get free(): number {
    return Math.max(0, MAX_CALLS - this.running);
  }

  start(call: RunnerCall): void {
    this.running++;
    void this.answer(call).finally(() => this.running--);
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    await this.closeSources(Infinity);
  }

  private readonly handlers: Handlers = {
    check: ({ type, config, timeoutMs }) => runCheck(type, config, { timeoutMs, browserPath: this.opts.browserPath }),
    database: (input) => this.database(input),
    warehouse: async ({ connection, timeoutMs, sql, params }) => {
      try {
        return await withReadOnly(connection, timeoutMs, async (c) => ({ rows: (await c.query(sql, params)).rows }));
      } catch (err) {
        if (err instanceof WarehouseConnectError) return { unreachable: err.message };
        throw err;
      }
    },
    'snmp.read': async ({ target, profile }) => {
      const client = new SnmpClient();
      try {
        return await readDevice(client, target, profile);
      } catch (err) {
        throw new Error(describeSnmpError(err));
      } finally {
        await client.close();
      }
    },
    'snmp.test': ({ target, profile }) => testAgent(target, profile),
    'snmp.scan': async ({ targets }) => {
      const client = new SnmpClient();
      const found: (AgentProbe | null)[] = targets.map(() => null);
      let next = 0;
      const worker = async () => {
        while (next < targets.length) {
          const i = next++;
          found[i] = await probeAgent(client, targets[i]!);
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(SCAN_AT_ONCE, targets.length) }, worker));
        return found;
      } finally {
        await client.close();
      }
    },
    traceroute: ({ target, maxHops }) => runTraceroute(target, { maxHops }),
    certificate: ({ target, options }) => scanEndpoint(target, options),
  };

  private async database({ connection, read, args }: Calls['database']['input']): Promise<unknown> {
    const method = DBM_READS.find((r) => r === read);
    if (!method) throw new Error(`This runner can't read “${read}”. Download the current one from the Locations page.`);
    const open = this.sources.get(connection) ?? { source: new PgSource(connection), used: 0 };
    open.used = Date.now();
    this.sources.set(connection, open);
    try {
      return await (open.source[method] as (...a: unknown[]) => Promise<unknown>).apply(open.source, args);
    } catch (err) {
      // A plan that can't be made says nothing about the connection; anything else starts over.
      if (method !== 'explain' && this.sources.get(connection) === open) {
        this.sources.delete(connection);
        await open.source.close().catch(() => undefined);
      }
      throw err;
    }
  }

  private async closeSources(usedBefore: number): Promise<void> {
    const idle = [...this.sources].filter(([, s]) => s.used < usedBefore);
    for (const [key] of idle) this.sources.delete(key);
    await Promise.all(idle.map(([, s]) => s.source.close().catch(() => undefined)));
  }

  private async answer(call: RunnerCall): Promise<void> {
    let answer: CallAnswer;
    try {
      const handler = this.handlers[call.kind] as ((input: unknown) => Promise<unknown>) | undefined;
      if (!handler) throw new Error('The runner is too old for this. Download the current one from the Locations page.');
      answer = { id: call.id, result: await handler(call.input) };
    } catch (err) {
      answer = { id: call.id, error: (errorMessage(err) || 'It failed without a reason').slice(0, 2000) };
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await this.opts.send(answer);
        return;
      } catch (err) {
        if (err instanceof AnswerRefused && answer.error === undefined) {
          answer = { id: call.id, error: `The answer could not be sent to Opsvorn: ${err.message}` };
        } else if (err instanceof AnswerRefused || attempt >= 3) {
          this.opts.log(`could not answer the server (${errorMessage(err)})`);
          return;
        }
        await sleep(500);
      }
    }
  }
}
