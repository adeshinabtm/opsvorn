import { errorMessage } from './util';

/** The line of a crashed worker's stderr that names the error, else its first line. */
export function stderrDetail(stderr: string): string {
  const lines = stderr.split('\n').filter((l) => l.trim());
  return (lines.find((l) => /\bError\b/.test(l)) ?? lines[0] ?? '').trim().slice(0, 300);
}

/** Why Chromium did not start and, on a private location, how to install it there. */
export function browserStartError(err: unknown, onRunner = Boolean(process.env.OPSVORN_RUNNER_TOKEN?.trim())): string {
  const message = `Could not start the browser: ${errorMessage(err).split('\n')[0]!.replace(/\.$/, '')}`;
  return onRunner
    ? `${message}. If Chromium is not installed on this private location, run "node opsvorn-runner.mjs install-browser" there or set OPSVORN_BROWSER_PATH.`
    : message;
}
