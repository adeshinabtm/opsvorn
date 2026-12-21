// Script steps: a short synchronous JavaScript function body run in a fresh V8 context with a
// time limit. Only JSON goes in and out (no host objects, no require, no timers, no eval), so a
// script can transform data but not reach the server. Script steps are admin-only.
import vm from 'node:vm';

export interface ScriptOutcome {
  output: unknown;
  logs: Array<{ level: 'info' | 'warn' | 'error'; message: string }>;
}

export class ScriptError extends Error {}

const MAX_OUTPUT = 512 * 1024;

// import() is syntax that no context option disables: it rejects with an error object of the host
// realm, whose constructor chain leads to a working Function (and so to `process`). Keywords cannot
// be written with escapes and code generation is off, so refusing the word anywhere in the source
// (strings and comments included) is sound.
const IMPORT_RE = /(^|[^A-Za-z0-9_$])import(?![A-Za-z0-9_$])/;

const PRELUDE = `
const __logs = [];
const __fmt = (args) => args.map((a) => { if (typeof a === 'string') return a; try { return JSON.stringify(a); } catch (e) { return String(a); } }).join(' ').slice(0, 2000);
const __log = (level) => (...args) => { if (__logs.length < 200) __logs.push({ level, message: __fmt(args) }); };
const console = { log: __log('info'), info: __log('info'), debug: __log('info'), warn: __log('warn'), error: __log('error') };
`;

/** Runs `code` with the run data as variables (`trigger`, `inputs`, `steps`, `run`, `workflow`, `item`, `index`, `error`, `now`). */
export function runScript(code: string, data: Record<string, unknown>, timeoutMs: number): ScriptOutcome {
  let input: string;
  try {
    input = JSON.stringify(data);
  } catch {
    throw new ScriptError('The run data could not be passed to the script');
  }
  const banned = IMPORT_RE.exec(code);
  if (banned) {
    const line = code.slice(0, banned.index + banned[1].length).split('\n').length;
    throw new ScriptError(`Syntax error: "import" is not available in scripts (write 'imp' + 'ort' in strings) (line ${line})`);
  }
  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox.__input = input;
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
  const source = `(function () {
"use strict";
${PRELUDE}
const { trigger, inputs, steps, run, workflow, item, index, error, now } = JSON.parse(__input);
const __result = (function () {
${code}
})();
if (__result !== null && typeof __result === 'object' && typeof __result.then === 'function') throw new Error('Scripts must be synchronous: promises and async functions are not supported');
return JSON.stringify({ result: __result === undefined ? null : __result, logs: __logs });
})()`;
  let script: vm.Script;
  try {
    script = new vm.Script(source, { filename: 'script.js' });
  } catch (err) {
    throw new ScriptError(`Syntax error: ${err instanceof Error ? err.message : String(err)}`);
  }
  let raw: unknown;
  try {
    raw = script.runInContext(context, { timeout: Math.max(10, Math.round(timeoutMs)), breakOnSigint: false });
  } catch (err) {
    const message = err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err);
    if (/Script execution timed out/i.test(message)) throw new ScriptError(`The script ran longer than ${timeoutMs >= 1000 ? `${timeoutMs / 1000} s` : `${timeoutMs} ms`}`);
    throw new ScriptError(message || 'The script failed');
  }
  if (typeof raw !== 'string') throw new ScriptError('The script result could not be converted to JSON');
  if (raw.length > MAX_OUTPUT) throw new ScriptError(`The script result is larger than ${MAX_OUTPUT / 1024} KB`);
  const parsed = JSON.parse(raw) as { result: unknown; logs: ScriptOutcome['logs'] };
  return { output: parsed.result, logs: parsed.logs };
}
