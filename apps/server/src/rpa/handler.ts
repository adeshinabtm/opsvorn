// The `rpa` task handler (runner/tasks.ts): runs one segment of a bot run, inside Opsvorn for the
// built-in location or on a private location's runner. The browser starts only when a step needs it.
import type { RunnerTask, TaskIO } from '../runner/tasks';
import { RPA_LIMITS } from '../shared/rpa';
import { BrowserDriver, type Driver } from './driver';
import { BotInterpreter } from './interpreter';
import type { RpaTaskPayload, RpaTaskResult } from './protocol';

function checkPayload(p: unknown): RpaTaskPayload {
  const payload = p as RpaTaskPayload;
  if (!payload || typeof payload !== 'object' || !payload.runId || !payload.bot?.definition || !Array.isArray(payload.bot.definition.steps)) {
    throw new Error('The task payload is not a bot run');
  }
  return payload;
}

/** Runs one RPA bot run segment on the server or a private location's runner. */
export async function handleTask(task: RunnerTask, io: TaskIO): Promise<RpaTaskResult> {
  const payload = checkPayload(task.payload);
  let driver: BrowserDriver | null = null;
  let starting: Promise<BrowserDriver> | null = null;
  const browser = async (): Promise<Driver> => {
    if (driver) return driver;
    starting ??= BrowserDriver.start({ executablePath: io.browserPath ?? null, viewport: payload.settings.viewport, maxDownloadBytes: RPA_LIMITS.maxDownloadBytes });
    const started = await starting;
    driver = started;
    if (io.signal.aborted) started.kill();
    return started;
  };
  const onAbort = () => driver?.kill();
  io.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const interpreter = new BotInterpreter({ payload, browser, signal: io.signal, emit: (u) => io.progress(u) });
    return await interpreter.run();
  } finally {
    io.signal.removeEventListener('abort', onAbort);
    const d = driver as BrowserDriver | null;
    if (d) await d.close();
  }
}
