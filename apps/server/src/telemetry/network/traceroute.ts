// Runs the system's traceroute and parses its output. Shared by the server and the private location
// runner, so nothing here may use the database.
import { spawn } from 'node:child_process';
import { reachableHost } from '../../lib/outbound-guard';
import { errorMessage } from '../../lib/util';
import { normalizeIp } from './ip';

export const TRACE_TIMEOUT_MS = 60_000;
const TRACEROUTES = ['traceroute', '/usr/sbin/traceroute', '/usr/bin/traceroute', '/usr/local/bin/traceroute'];

export interface RawHop {
  ttl: number;
  ip: string | null;
  rtts: (number | null)[];
}

export interface TracerouteResult {
  /** Address the target resolved to (null when unknown). */
  targetIp: string | null;
  hops: RawHop[];
  /** The command could not run or the target could not be resolved. */
  error?: string;
  /** No traceroute command where it was asked to run. */
  unsupported?: boolean;
}

/** Parses `traceroute -n` output (BSD / macOS and Linux formats, multi-responder hops). */
export function parseTraceroute(stdout: string, stderr = ''): Omit<TracerouteResult, 'error' | 'unsupported'> {
  const header = /traceroute to \S+ \(([^)]+)\)/.exec(`${stderr}\n${stdout}`);
  const targetIp = header ? normalizeIp(header[1]!) : null;
  const hops: (RawHop & { counts: Map<string, number> })[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    let hop = hops[hops.length - 1];
    let rest: string;
    if (m) {
      hop = { ttl: Number(m[1]), ip: null, rtts: [], counts: new Map() };
      hops.push(hop);
      rest = m[2]!;
    } else if (hop && /^\s+[0-9a-f:.(]/i.test(line)) {
      rest = line;
    } else continue;
    const tokens = rest.trim().split(/\s+/);
    let current: string | null = null;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t === '*') {
        hop.rtts.push(null);
      } else if (/^\d+(\.\d+)?$/.test(t) && tokens[i + 1] === 'ms') {
        hop.rtts.push(Number(t));
        if (current) hop.counts.set(current, (hop.counts.get(current) ?? 0) + 1);
        i++;
      } else {
        const ip = normalizeIp(t.replace(/^\((.*)\)$/, '$1'));
        if (ip) current = ip;
      }
    }
  }
  return {
    targetIp,
    hops: hops.map(({ counts, ...h }) => {
      let best: string | null = null;
      for (const [ip, n] of counts) if (!best || n > counts.get(best)!) best = ip;
      return { ...h, ip: best };
    }),
  };
}

export async function runTraceroute(target: string, opts: { maxHops: number }): Promise<TracerouteResult> {
  let host: string;
  try {
    host = await reachableHost(target);
  } catch (err) {
    return { targetIp: null, hops: [], error: errorMessage(err) };
  }
  const args = ['-n', '-q', '3', '-w', '1', '-m', String(opts.maxHops), host];
  const attempt = (i: number): Promise<TracerouteResult> =>
    new Promise((resolve) => {
      if (i >= TRACEROUTES.length) {
        resolve({ targetIp: null, hops: [], unsupported: true, error: 'The traceroute program is not installed where this test runs' });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawn(TRACEROUTES[i]!, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => child.kill('SIGKILL'), TRACE_TIMEOUT_MS);
      child.stdout.on('data', (d: Buffer) => {
        if (stdout.length < 200_000) stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < 20_000) stderr += d.toString('utf8');
      });
      child.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (err.code === 'ENOENT') resolve(attempt(i + 1));
        else resolve({ targetIp: null, hops: [], error: errorMessage(err) });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        const parsed = parseTraceroute(stdout, stderr);
        const problem = stderr
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l && !/^traceroute to /.test(l) && !/^traceroute: Warning/i.test(l));
        if (!parsed.hops.length && code !== 0) resolve({ ...parsed, error: problem || `traceroute exited with code ${code}` });
        else resolve(parsed);
      });
    });
  return attempt(0);
}
