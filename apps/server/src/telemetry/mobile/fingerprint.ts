// Crash grouping: crashes with the same kind, exception type and top in-app frames (symbolicated
// function names, or image + offset while symbols are missing) form one issue. A fingerprint sent
// by the app (`error.fingerprint`) always wins.
import { createHash } from 'node:crypto';
import type { CrashKind, MobileFrame } from '../../shared/mobile';
import { errorFingerprint, normalizeErrorMessage, normalizeFrameFile } from '../rum/fingerprint';

export const FINGERPRINT_FRAMES = 5;

/** `SIGABRT (#0)` -> `SIGABRT`, `EXC_BAD_ACCESS (SIGSEGV)` stays as is. */
export function normalizeErrorType(type: string | null | undefined): string {
  return String(type ?? '')
    .replace(/\s*\(#\d+\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function frameKey(f: MobileFrame): string {
  if (f.function) {
    // Lambdas, closures and generated suffixes vary between builds.
    const fn = f.function
      .replace(/\$\$Lambda\$[\w$/]+/g, '$$Lambda')
      .replace(/\$lambda-?\d+/g, '$lambda')
      .replace(/<anonymous closure>/g, '<closure>')
      .replace(/\s*\+\s*\d+$/, '');
    const file = f.file ? (normalizeFrameFile(f.file) ?? f.file).replace(/^.*\//, '') : '';
    return `${f.module ?? ''}|${fn}|${file}`;
  }
  if (f.offset !== null && f.offset !== undefined) return `${f.module ?? ''}|+0x${f.offset.toString(16)}`;
  return `${f.module ?? ''}|${normalizeFrameFile(f.file) ?? ''}`;
}

/** The frame shown as the issue's culprit: `function (file:line)` or `image + offset`. */
export function culpritFrame(frames: MobileFrame[]): MobileFrame | null {
  return frames.find((f) => f.inApp) ?? frames[0] ?? null;
}

export function describeFrame(f: MobileFrame | null): string | null {
  if (!f) return null;
  const file = f.file ? `${f.file.replace(/^.*\//, '')}${f.line ? `:${f.line}` : ''}` : null;
  if (f.function) return file ? `${f.function} (${file})` : f.module && !f.function.startsWith(f.module) ? `${f.function} (${f.module})` : f.function;
  if (f.offset !== null && f.offset !== undefined) return `${f.module ?? '?'} + ${f.offset}`;
  return file ?? f.module;
}

export interface CrashFingerprintInput {
  kind: CrashKind;
  errorType: string;
  message: string;
  frames: MobileFrame[];
  custom?: string | null;
}

export function crashFingerprint(input: CrashFingerprintInput): { fingerprint: string; culprit: string | null } {
  const culprit = describeFrame(culpritFrame(input.frames));
  const hash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);
  if (input.custom && input.custom.trim()) return { fingerprint: hash(`custom\n${input.custom.trim()}`), culprit };
  const type = normalizeErrorType(input.errorType);
  const inApp = input.frames.filter((f) => f.inApp && (f.function || f.offset !== null || f.file)).slice(0, FINGERPRINT_FRAMES);
  if (inApp.length) return { fingerprint: hash(['mobile', input.kind, type, ...inApp.map(frameKey)].join('\n')), culprit };
  const any = input.frames.slice(0, FINGERPRINT_FRAMES);
  if (any.length) return { fingerprint: hash(['mobile', input.kind, type, normalizeErrorMessage(input.message), ...any.map(frameKey)].join('\n')), culprit };
  // No frames at all (watchdog terminations, some ANRs): fall back to RUM message grouping.
  const rum = errorFingerprint({ type: `${input.kind}:${type}`, message: input.message, stack: null, source: 'source' });
  return { fingerprint: rum.fingerprint, culprit: culprit ?? rum.culprit };
}
