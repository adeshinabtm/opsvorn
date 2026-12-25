// Action registry: every catalog entry in shared/workflows.ts has a handler here.
import { errorMessage } from '../../lib/util';
import type { ConnectionKind } from '../../shared/workflows';
import type { ResolvedConnection } from '../connections';
import { AWS_ACTIONS, testAws } from './aws';
import { GITHUB_ACTIONS, testGithub } from './github';
import { HTTP_ACTIONS, testHttp } from './http';
import { KUBERNETES_ACTIONS, testKubernetes } from './kubernetes';
import type { CallOptions } from './net';
import { SLACK_ACTIONS, testSlack } from './slack';
import { TELEMETRY_ACTIONS } from './telemetry';
import { invalid, kv, str, type ActionHandler } from './types';
import { OPSVORN_ACTIONS } from './opsvorn';

export { ActionError, type ActionContext, type ActionHandler, type RunInfo } from './types';

const UTILITY_ACTIONS: Record<string, ActionHandler> = {
  'util.set': async (inputs) => {
    const values = kv(inputs.values);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(values)) {
      const key = k.trim();
      if (!key) continue;
      if (!/^[A-Za-z_][\w-]*$/.test(key)) throw invalid(`"${key}" is not a valid name (letters, digits, _ and -)`);
      clean[key] = v;
    }
    return clean;
  },
  'util.log': async (inputs, ac) => {
    const message = str(inputs.message);
    ac.log(message || '(empty message)');
    return { message };
  },
};

export const ACTION_HANDLERS: Record<string, ActionHandler> = {
  ...OPSVORN_ACTIONS,
  ...TELEMETRY_ACTIONS,
  ...HTTP_ACTIONS,
  ...GITHUB_ACTIONS,
  ...KUBERNETES_ACTIONS,
  ...AWS_ACTIONS,
  ...SLACK_ACTIONS,
  ...UTILITY_ACTIONS,
};

const TESTERS: Record<ConnectionKind, (conn: ResolvedConnection, opts: CallOptions) => Promise<string>> = {
  http: testHttp,
  github: testGithub,
  kubernetes: testKubernetes,
  aws: testAws,
  slack: testSlack,
};

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  durationMs: number;
}

export async function testConnection(conn: ResolvedConnection): Promise<ConnectionTestResult> {
  const started = Date.now();
  try {
    const message = await TESTERS[conn.kind](conn, { timeoutMs: 10_000 });
    return { ok: true, message, durationMs: Date.now() - started };
  } catch (err) {
    return { ok: false, message: errorMessage(err), durationMs: Date.now() - started };
  }
}
