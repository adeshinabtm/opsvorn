// The real private location runner, started from source as its own process.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export async function startRunner(url: string, token: string): Promise<{ stop(): Promise<void>; output(): string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/runner/agent.ts', import.meta.url))], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, OPSVORN_URL: url, OPSVORN_RUNNER_TOKEN: token, OPSVORN_RUNNER_HOST_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      if (/connected/i.test(output)) resolve();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', () => reject(new Error(`The runner stopped: ${output}`)));
  });
  return {
    output: () => output,
    stop: async () => {
      child.kill('SIGTERM');
      await exited;
    },
  };
}
