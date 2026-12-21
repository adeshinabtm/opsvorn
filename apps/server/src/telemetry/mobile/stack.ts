// Crash stack parsing for every mobile platform and symbolication against uploaded symbol files:
// Apple (PLCrashReporter-style lines + binary images), Android JVM (R8), Android NDK, React Native
// and browser JavaScript (source maps) and Flutter (plain or obfuscated Dart traces).
import type { BinaryImage, MissingSymbol, MobileFrame, MobileThread, SymbolicationState } from '../../shared/mobile';
import { lookupAddress, normalizeDebugId, type NativeSymbols } from './native';
import type { R8Mapping } from './r8';
import type { SourceMap } from './sourcemap';

export type StackFlavor = 'apple' | 'jvm' | 'ndk' | 'js' | 'dart';

export const MAX_FRAMES = 128;
export const MAX_THREADS = 64;

/** Looks up uploaded symbols. Implementations cache; misses return null. */
export interface SymbolResolver {
  native(q: { format: 'macho' | 'elf'; debugId: string | null; name: string | null; arch: string | null; flutter?: boolean }): Promise<NativeSymbols | null>;
  r8(q: { buildId: string | null }): Promise<R8Mapping | null>;
  sourcemap(q: { file: string }): Promise<SourceMap | null>;
}

export interface CrashInput {
  /** Datadog `error.source_type` (ios, android, ndk, react-native, flutter, browser) or a platform. */
  sourceType: string | null;
  stack: string;
  threads?: Array<{ name?: string | null; crashed?: boolean | null; stack?: string | null; state?: string | null }> | null;
  binaryImages?: BinaryImage[] | null;
  /** Android `build_id` (R8 mapping id) when the SDK reports it. */
  buildId?: string | null;
  arch?: string | null;
}

export interface SymbolicationResult {
  frames: MobileFrame[];
  threads: MobileThread[];
  status: SymbolicationState;
  missing: MissingSymbol[];
  /** Deobfuscated exception type and message (JVM). */
  errorType?: string | null;
  message?: string | null;
  /** The stack trace rewritten with symbolicated frames (for copy and paste). */
  text: string;
  binaryImages: BinaryImage[];
}

// ---------------------------------------------------------------------------- flavor detection

export function flavorOf(sourceType: string | null | undefined, stack: string): StackFlavor {
  const st = (sourceType ?? '').toLowerCase();
  if (st === 'ndk' || st === 'ndk+il2cpp') return 'ndk';
  if (st === 'flutter') return 'dart';
  if (st === 'react-native' || st === 'browser' || st === 'expo') return 'js';
  if (st === 'ios' || st === 'macos' || st === 'tvos' || st === 'watchos') return 'apple';
  if (st === 'android') return /^\s*#?\d+\s+pc\s+[0-9a-f]+\s/im.test(stack) ? 'ndk' : 'jvm';
  if (/^\s*#\d+\s+(?:abs\s+[0-9a-f]+|.+\(package:|.+\(dart:)/m.test(stack)) return 'dart';
  if (/^\s*#?\d+\s+pc\s+[0-9a-f]+\s/im.test(stack)) return 'ndk';
  if (/^\s*\d+\s+.+?\s+0x[0-9a-f]+\s+/im.test(stack)) return 'apple';
  if (/^\s*at\s+[\w$.<>]+\(.*\)\s*$/m.test(stack)) return 'jvm';
  return 'js';
}

// ---------------------------------------------------------------------------- in-app rules

const APPLE_SYSTEM = /^(?:lib(?:system|dyld|objc|dispatch|c\+\+|swift|xpc|sqlite3|z|icucore|BacktraceRecording)|CoreFoundation|Foundation|UIKit|UIKitCore|CFNetwork|GraphicsServices|QuartzCore|CoreGraphics|Security|WebKit|JavaScriptCore|SwiftUI|Combine|dyld|AppKit|FrontBoardServices|BaseBoard|RunningBoardServices|CoreData|AVFoundation|MapKit|SpringBoard)/;
const JVM_SYSTEM = /^(?:java|javax|jdk|sun|kotlin|kotlinx|android|androidx|com\.android|dalvik|libcore|com\.google\.android|com\.google\.firebase|okhttp3|okio|retrofit2|com\.squareup|io\.reactivex|com\.facebook\.react|com\.facebook\.hermes|io\.flutter|com\.datadog|org\.chromium|org\.json|org\.jetbrains)\./;

function jsInApp(file: string | null): boolean {
  if (!file) return false;
  return !/node_modules|\/react-native\/Libraries\/|\[native code\]|^native$|<anonymous>|InternalBytecode|^address at/.test(file);
}

function dartInApp(file: string | null): boolean {
  if (!file) return true;
  return !/^(?:dart:|package:flutter\/|package:flutter_|package:datadog_)/.test(file);
}

function ndkInApp(path: string): boolean {
  return !/^\/(?:system|apex|vendor|product)\//.test(path) && !/\/(?:libc|libart|libm|libdl|liblog|libutils|libbase|libhwui|libandroid_runtime|libandroid|libbinder|libgui|libEGL|libGLES\w*|libvulkan|libflutter|libhermes|libjsc|libreactnativejni|libfbjni)\.so$/.test(path);
}

const basename = (p: string) => p.replace(/[?#].*$/, '').replace(/^.*[\\/]/, '');

// ---------------------------------------------------------------------------- parsers

interface AppleFrame extends MobileFrame {
  loadAddress: number | null;
}

const APPLE_LINE = /^\s*(\d+)\s+(.+?)\s+(0x[0-9a-fA-F]+)\s+(.+?)\s*$/;

export function parseAppleFrames(stack: string): AppleFrame[] {
  const frames: AppleFrame[] = [];
  for (const raw of stack.split('\n')) {
    if (frames.length >= MAX_FRAMES) break;
    const m = APPLE_LINE.exec(raw);
    if (!m) continue;
    const module = m[2]!.trim();
    const address = m[3]!;
    const rest = m[4]!;
    let loadAddress: number | null = null;
    let offset: number | null = null;
    let fn: string | null = null;
    let lm: RegExpExecArray | null;
    if ((lm = /^(0x[0-9a-fA-F]+)\s*\+\s*(\d+)$/.exec(rest))) {
      loadAddress = parseInt(lm[1]!, 16);
      offset = Number(lm[2]);
    } else if ((lm = /^(.*?)\s*\+\s*(\d+)$/.exec(rest))) {
      fn = lm[1]!.trim() || null;
    } else fn = rest.trim() || null;
    frames.push({ function: fn, file: null, line: null, column: null, module, address, offset, loadAddress, inApp: !APPLE_SYSTEM.test(module), raw: raw.trim() });
  }
  return frames;
}

interface JvmSection {
  header: string;
  type: string;
  message: string;
  frames: MobileFrame[];
  causedBy: boolean;
  suppressed: boolean;
}

const JVM_AT = /^\s*at\s+(?:[\w.]+\/\/?)?(?:[\w.$-]+@[\w.-]+\/)?([\w$.<>~-]+)\.([\w$<>~-]+)\((.*?)\)\s*$/;

export function parseJvmSections(stack: string): JvmSection[] {
  const sections: JvmSection[] = [];
  let current: JvmSection | null = null;
  let pendingHeader: string[] = [];
  const open = (header: string, causedBy: boolean, suppressed: boolean): JvmSection => {
    const h = header.trim();
    const colon = h.indexOf(': ');
    const type = (colon > 0 ? h.slice(0, colon) : h).trim();
    const section: JvmSection = { header: h, type, message: colon > 0 ? h.slice(colon + 2) : '', frames: [], causedBy, suppressed };
    sections.push(section);
    return section;
  };
  for (const raw of stack.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const at = JVM_AT.exec(line);
    if (at) {
      if (!current) current = open(pendingHeader.join('\n') || 'Exception', false, false);
      pendingHeader = [];
      const cls = at[1]!;
      const method = at[2]!;
      const loc = at[3]!;
      let file: string | null = null;
      let ln: number | null = null;
      const lm = /^(.*?)(?::(\d+))?$/.exec(loc);
      if (lm) {
        file = lm[1] && !/^(?:Native Method|Unknown Source)$/.test(lm[1]) ? lm[1] : null;
        ln = lm[2] ? Number(lm[2]) : null;
      }
      if (current.frames.length < MAX_FRAMES) {
        current.frames.push({ function: `${cls}.${method}`, file, line: ln, column: null, module: cls.includes('.') ? cls.slice(0, cls.lastIndexOf('.')) : null, inApp: !JVM_SYSTEM.test(cls), raw: line.trim() });
      }
      continue;
    }
    const cause = /^\s*(Caused by|Suppressed):\s*(.*)$/.exec(line);
    if (cause) {
      current = open(cause[2]!, cause[1] === 'Caused by', cause[1] === 'Suppressed');
      continue;
    }
    if (/^\s*\.\.\.\s*\d+\s+(?:more|common frames omitted)/.test(line)) continue;
    if (current && current.frames.length === 0) current.header += `\n${line}`;
    else if (!current && line.trim()) pendingHeader.push(line);
  }
  if (!sections.length && pendingHeader.length) open(pendingHeader.join('\n'), false, false);
  return sections;
}

const NDK_LINE = /^\s*#?(\d+)\s+pc\s+([0-9a-fA-F]+)\s+(\S.*?)(?:\s+\((?!BuildId:)([^()]*?)(?:\+(\d+))?\))?(?:\s+\(BuildId:\s*([0-9a-fA-F]+)\))?\s*$/;

interface NdkFrame extends MobileFrame {
  buildId: string | null;
  path: string;
}

export function parseNdkFrames(stack: string): NdkFrame[] {
  const frames: NdkFrame[] = [];
  for (const raw of stack.split('\n')) {
    if (frames.length >= MAX_FRAMES) break;
    const m = NDK_LINE.exec(raw);
    if (!m) continue;
    const path = m[3]!.trim();
    frames.push({
      function: m[4]?.trim() || null,
      file: null,
      line: null,
      column: null,
      module: basename(path),
      path,
      address: `0x${m[2]!.toLowerCase().replace(/^0+(?=.)/, '')}`,
      offset: parseInt(m[2]!, 16),
      buildId: normalizeDebugId(m[6] ?? null),
      inApp: ndkInApp(path),
      raw: raw.trim(),
    });
  }
  return frames;
}

const V8_LINE = /^\s*at (?:(.+?) \()?(?:address at )?(.+?):(\d+):(\d+)\)?\s*$/;
const V8_NOPOS = /^\s*at (?:(.+?) \()?(.+?)\)?\s*$/;
const JSC_LINE = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/;
const JSC_NATIVE = /^\s*(.*?)@\[native code\]\s*$/;

export function parseJsFrames(stack: string): MobileFrame[] {
  const frames: MobileFrame[] = [];
  const fnName = (v: string | undefined) => {
    const s = (v ?? '').replace(/^async /, '').replace(/^new /, '').trim();
    return s && s !== '<anonymous>' && s !== '?' && s !== 'anonymous' ? s.slice(0, 200) : null;
  };
  for (const raw of stack.split('\n')) {
    if (frames.length >= MAX_FRAMES) break;
    let m = V8_LINE.exec(raw);
    if (m) {
      const file = m[2]!.replace(/^address at /, '');
      frames.push({ function: fnName(m[1]), file, line: Number(m[3]), column: Number(m[4]), module: basename(file) || null, inApp: jsInApp(file), raw: raw.trim() });
      continue;
    }
    if (/^\s*at /.test(raw) && (m = V8_NOPOS.exec(raw))) {
      frames.push({ function: fnName(m[1]), file: m[2] ?? null, line: null, column: null, module: null, inApp: false, raw: raw.trim() });
      continue;
    }
    if ((m = JSC_NATIVE.exec(raw))) {
      frames.push({ function: fnName(m[1]), file: '[native code]', line: null, column: null, module: null, inApp: false, raw: raw.trim() });
      continue;
    }
    if (raw.includes('@') && (m = JSC_LINE.exec(raw))) {
      const file = m[2]!;
      frames.push({ function: fnName(m[1]), file, line: Number(m[3]), column: Number(m[4]), module: basename(file) || null, inApp: jsInApp(file), raw: raw.trim() });
    }
  }
  return frames;
}

interface DartFrame extends MobileFrame {
  virt: number | null;
}

export interface DartTrace {
  frames: DartFrame[];
  buildId: string | null;
  arch: string | null;
  obfuscated: boolean;
}

const DART_LINE = /^\s*#(\d+)\s+(.+?) \((.+?)\)\s*$/;
const DART_ABS = /^\s*#(\d+)\s+abs\s+([0-9a-fA-F]+)(?:\s+virt\s+([0-9a-fA-F]+))?(?:\s+(.*?))?\s*$/;

export function parseDartTrace(stack: string): DartTrace {
  const out: DartTrace = { frames: [], buildId: null, arch: null, obfuscated: false };
  for (const raw of stack.split('\n')) {
    if (out.frames.length >= MAX_FRAMES) break;
    let m: RegExpExecArray | null;
    if ((m = /build_id:\s*'?([0-9a-fA-F]+)'?/.exec(raw))) {
      out.buildId = normalizeDebugId(m[1]);
      continue;
    }
    if ((m = /^\s*os:\s*\S+\s+arch:\s*(\S+)/.exec(raw))) {
      out.arch = m[1]!;
      continue;
    }
    if ((m = DART_ABS.exec(raw))) {
      out.obfuscated = true;
      out.frames.push({
        function: m[4] && !/^_kDart/.test(m[4]) ? m[4] : null,
        file: null,
        line: null,
        column: null,
        module: m[4]?.match(/^(_kDart\w+)/)?.[1] ?? null,
        address: `0x${m[2]!.replace(/^0+(?=.)/, '')}`,
        offset: m[3] ? parseInt(m[3], 16) : null,
        virt: m[3] ? parseInt(m[3], 16) : null,
        inApp: true,
        raw: raw.trim(),
      });
      continue;
    }
    if ((m = DART_LINE.exec(raw))) {
      const loc = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(m[3]!)!;
      const file = loc[1] || null;
      out.frames.push({
        function: m[2]!.trim() || null,
        file,
        line: loc[2] ? Number(loc[2]) : null,
        column: loc[3] ? Number(loc[3]) : null,
        module: file?.match(/^package:([^/]+)\//)?.[1] ?? (file?.startsWith('dart:') ? file.split('/')[0]! : null),
        inApp: dartInApp(file),
        virt: null,
        raw: raw.trim(),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------- symbolication

interface Tally {
  needed: number;
  resolved: number;
  missing: Map<string, MissingSymbol>;
}

const newTally = (): Tally => ({ needed: 0, resolved: 0, missing: new Map() });

function addMissing(t: Tally, m: MissingSymbol) {
  const key = `${m.kind}|${m.debugId ?? ''}|${m.name ?? ''}|${m.arch ?? ''}`;
  if (!t.missing.has(key)) t.missing.set(key, m);
}

function statusOf(t: Tally): SymbolicationState {
  if (!t.needed) return 'not_needed';
  if (t.resolved >= t.needed) return 'full';
  return t.resolved > 0 ? 'partial' : 'missing';
}

function parseHex(v: string | null | undefined): number | null {
  if (!v) return null;
  const n = parseInt(String(v).replace(/^0x/i, ''), 16);
  return Number.isFinite(n) ? n : null;
}

async function symbolicateApple(frames: AppleFrame[], images: BinaryImage[], arch: string | null, resolver: SymbolResolver, t: Tally): Promise<MobileFrame[]> {
  const byName = new Map(images.map((i) => [i.name, i]));
  const out: MobileFrame[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    let image = byName.get(f.module ?? '');
    const addr = parseHex(f.address);
    if (!image && addr !== null) {
      image = images.find((im) => {
        const lo = parseHex(im.loadAddress);
        const hi = parseHex(im.maxAddress);
        return lo !== null && hi !== null && addr >= lo && addr <= hi;
      });
    }
    const inApp = image ? !image.isSystem : f.inApp;
    const frame: MobileFrame = { function: f.function, file: null, line: null, column: null, module: f.module, address: f.address, offset: f.offset ?? null, inApp, raw: f.raw };
    let offset = f.offset ?? null;
    if (offset === null && addr !== null && image) {
      const lo = parseHex(image.loadAddress);
      if (lo !== null && addr >= lo) offset = addr - lo;
    }
    const needs = inApp && offset !== null;
    if (needs) {
      t.needed++;
      const info = await resolver.native({ format: 'macho', debugId: normalizeDebugId(image?.uuid), name: f.module, arch: image?.arch ?? arch });
      if (info) {
        const loc = lookupAddress(info, info.textVmaddr + offset! - (i > 0 ? 1 : 0));
        if (loc) {
          t.resolved++;
          frame.function = loc.function ?? frame.function;
          frame.file = loc.file;
          frame.line = loc.line;
          frame.symbolicated = true;
          if (image) image.symbolicated = true;
        } else t.resolved++;
      } else {
        addMissing(t, { kind: 'macho', name: f.module, debugId: normalizeDebugId(image?.uuid), arch: image?.arch ?? arch, version: null, build: null });
      }
    }
    out.push(frame);
  }
  return out;
}

function looksObfuscated(frames: MobileFrame[]): boolean {
  return frames.some((f) => {
    if (!f.inApp) return false;
    if (f.file === 'SourceFile' || /^r8-map-id-/.test(f.file ?? '')) return true;
    const parts = (f.function ?? '').split('.');
    const method = parts.pop() ?? '';
    const cls = (parts.pop() ?? '').split('$')[0] ?? '';
    return cls.length > 0 && cls.length <= 2 && method.length <= 2;
  });
}

async function symbolicateJvm(sections: JvmSection[], buildId: string | null, resolver: SymbolResolver, t: Tally): Promise<{ sections: JvmSection[]; header: { type: string; message: string } | null }> {
  const all = sections.flatMap((s) => s.frames);
  if (!looksObfuscated(all)) return { sections, header: null };
  const needed = all.filter((f) => f.inApp).length || 1;
  t.needed += needed;
  const mapId = buildId ?? all.map((f) => /^r8-map-id-([0-9a-f]+)/.exec(f.file ?? '')?.[1]).find(Boolean) ?? null;
  const mapping = await resolver.r8({ buildId: mapId });
  if (!mapping) {
    addMissing(t, { kind: 'r8', name: null, debugId: mapId, arch: null, version: null, build: null });
    return { sections, header: null };
  }
  const out: JvmSection[] = [];
  for (const s of sections) {
    const frames: MobileFrame[] = [];
    for (const f of s.frames) {
      const fn = f.function ?? '';
      const dot = fn.lastIndexOf('.');
      const cls = dot > 0 ? fn.slice(0, dot) : fn;
      const method = dot > 0 ? fn.slice(dot + 1) : fn;
      const expanded = mapping.deobfuscateFrame(cls, method, f.line, f.file);
      if (!expanded) {
        frames.push(f);
        continue;
      }
      for (const e of expanded) {
        const inApp = !JVM_SYSTEM.test(e.className);
        frames.push({
          function: `${e.className}.${e.method}`,
          file: e.file,
          line: e.line,
          column: null,
          module: e.className.includes('.') ? e.className.slice(0, e.className.lastIndexOf('.')) : null,
          inApp,
          symbolicated: true,
          inlined: e.inlined || undefined,
          raw: f.raw,
        });
      }
    }
    const header = mapping.deobfuscateText(s.header);
    const colon = header.indexOf(': ');
    out.push({ ...s, header, type: (colon > 0 ? header.slice(0, colon) : header).trim(), message: colon > 0 ? header.slice(colon + 2) : '', frames });
  }
  t.resolved += needed;
  return { sections: out, header: out[0] ? { type: out[0].type, message: out[0].message } : null };
}

async function symbolicateNdk(frames: NdkFrame[], arch: string | null, resolver: SymbolResolver, t: Tally): Promise<MobileFrame[]> {
  const out: MobileFrame[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    const frame: MobileFrame = { function: f.function, file: null, line: null, column: null, module: f.module, address: f.address, offset: f.offset ?? null, inApp: f.inApp, raw: f.raw };
    if (f.inApp && f.offset !== null && f.offset !== undefined) {
      t.needed++;
      const info = await resolver.native({ format: 'elf', debugId: f.buildId, name: f.module, arch });
      if (info) {
        t.resolved++;
        const loc = lookupAddress(info, info.textVmaddr + f.offset - (i > 0 ? 1 : 0));
        if (loc) {
          frame.function = loc.function ?? frame.function;
          frame.file = loc.file;
          frame.line = loc.line;
          frame.symbolicated = true;
        }
      } else addMissing(t, { kind: 'elf', name: f.module, debugId: f.buildId, arch, version: null, build: null });
    }
    out.push(frame);
  }
  return out;
}

function looksMinified(f: MobileFrame): boolean {
  if (!f.file) return false;
  if (/\.(?:jsbundle|bundle|hbc)$/.test(basename(f.file))) return true;
  return (f.line ?? 0) <= 3 && (f.column ?? 0) > 300;
}

async function symbolicateJs(frames: MobileFrame[], resolver: SymbolResolver, t: Tally): Promise<MobileFrame[]> {
  const maps: Array<SourceMap | null> = [];
  for (const f of frames) maps.push(f.inApp && f.file && f.line ? await resolver.sourcemap({ file: f.file }) : null);
  const out: MobileFrame[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    const map = maps[i];
    const needs = f.inApp && looksMinified(f);
    if (needs) t.needed++;
    if (!map || !f.line || !f.column) {
      if (needs) addMissing(t, { kind: 'sourcemap', name: f.file ? basename(f.file) : null, debugId: null, arch: null, version: null, build: null });
      out.push(f);
      continue;
    }
    const pos = map.lookup(f.line, f.column);
    if (!pos) {
      if (needs) t.resolved++;
      out.push(f);
      continue;
    }
    if (needs) t.resolved++;
    // The function name of a frame is the original token at its caller's call site.
    let name: string | null = null;
    const caller = frames[i + 1];
    const callerMap = maps[i + 1];
    if (caller && callerMap && caller.line && caller.column) name = callerMap.lookup(caller.line, caller.column, false)?.name ?? null;
    out.push({
      ...f,
      function: name ?? f.function,
      file: pos.source,
      line: pos.line,
      column: pos.column,
      // The bundle name differs per OS (index.android.bundle, main.jsbundle): dropping it lets the
      // same JavaScript crash group into one issue across iOS and Android.
      module: null,
      inApp: jsInApp(pos.source),
      symbolicated: true,
      context: pos.context ?? null,
    });
  }
  return out;
}

async function symbolicateDart(trace: DartTrace, arch: string | null, resolver: SymbolResolver, t: Tally): Promise<MobileFrame[]> {
  if (!trace.obfuscated) return trace.frames.map(({ virt: _v, ...f }) => f);
  const a = trace.arch ?? arch;
  t.needed += trace.frames.length;
  const info = await resolver.native({ format: 'elf', debugId: trace.buildId, name: null, arch: a, flutter: true });
  if (!info) {
    addMissing(t, { kind: 'elf', name: 'Flutter symbols', debugId: trace.buildId, arch: a, version: null, build: null });
    return trace.frames.map(({ virt: _v, ...f }) => f);
  }
  t.resolved += trace.frames.length;
  return trace.frames.map(({ virt, ...f }, i) => {
    if (virt === null) return f;
    const loc = lookupAddress(info, virt - (i > 0 ? 1 : 0));
    if (!loc) return f;
    const fn = loc.function && !/^_kDart/.test(loc.function) ? loc.function : null;
    return { ...f, function: fn ?? f.function, file: loc.file, line: loc.line, inApp: dartInApp(loc.file), symbolicated: true };
  });
}

function frameText(f: MobileFrame, i: number, flavor: StackFlavor): string {
  const loc = f.file ? `${f.file}${f.line ? `:${f.line}${f.column ? `:${f.column}` : ''}` : ''}` : null;
  if (flavor === 'jvm') return `\tat ${f.function ?? '?'}(${loc ?? 'Unknown Source'})`;
  if (flavor === 'js') return `    at ${f.function ?? '<anonymous>'} (${loc ?? 'native'})`;
  if (flavor === 'dart') return `#${i}      ${f.function ?? '<unknown>'} (${loc ?? f.address ?? '?'})`;
  const where = f.function ? `${f.function}${loc ? ` (${loc})` : ''}` : f.offset !== null && f.offset !== undefined ? `+ ${f.offset}` : '?';
  return `${String(i).padEnd(4)}${(f.module ?? '?').padEnd(32)} ${f.address ?? ''} ${where}`;
}

/** Parses and symbolicates a crash (the crashed thread and every other thread). */
export async function symbolicateCrash(input: CrashInput, resolver: SymbolResolver): Promise<SymbolicationResult> {
  const flavor = flavorOf(input.sourceType, input.stack);
  const tally = newTally();
  const images = (input.binaryImages ?? []).map((i) => ({ ...i, symbolicated: false }));
  let errorType: string | null = null;
  let message: string | null = null;

  const one = async (stack: string): Promise<{ frames: MobileFrame[]; text: string }> => {
    if (flavor === 'apple') {
      const frames = await symbolicateApple(parseAppleFrames(stack), images, input.arch ?? null, resolver, tally);
      return { frames, text: frames.map((f, i) => frameText(f, i, flavor)).join('\n') };
    }
    if (flavor === 'ndk') {
      const frames = await symbolicateNdk(parseNdkFrames(stack), input.arch ?? null, resolver, tally);
      return { frames, text: frames.map((f, i) => frameText(f, i, flavor)).join('\n') };
    }
    if (flavor === 'dart') {
      const frames = await symbolicateDart(parseDartTrace(stack), input.arch ?? null, resolver, tally);
      return { frames, text: frames.map((f, i) => frameText(f, i, flavor)).join('\n') };
    }
    if (flavor === 'js') {
      const frames = await symbolicateJs(parseJsFrames(stack), resolver, tally);
      return { frames, text: frames.map((f, i) => frameText(f, i, flavor)).join('\n') };
    }
    const parsed = parseJvmSections(stack);
    const { sections, header } = await symbolicateJvm(parsed, input.buildId ?? null, resolver, tally);
    if (header && errorType === null) {
      errorType = header.type;
      message = header.message;
    }
    // The innermost cause with app frames explains the crash best.
    const primary = [...sections].reverse().find((s) => !s.suppressed && s.frames.some((f) => f.inApp)) ?? sections[0];
    const text = sections
      .map((s, i) => [`${i === 0 ? '' : s.suppressed ? 'Suppressed: ' : 'Caused by: '}${s.header}`, ...s.frames.map((f, j) => frameText(f, j, flavor))].join('\n'))
      .join('\n');
    return { frames: primary?.frames ?? [], text };
  };

  const main = await one(input.stack ?? '');
  const threads: MobileThread[] = [];
  let crashedFrames: MobileFrame[] | null = null;
  for (const th of (input.threads ?? []).slice(0, MAX_THREADS)) {
    const stack = th.stack ?? '';
    const res = stack === input.stack ? main : await one(stack);
    threads.push({ name: th.name ?? 'Thread', crashed: !!th.crashed, state: th.state ?? null, frames: res.frames });
    if (th.crashed && !crashedFrames) crashedFrames = res.frames;
  }
  const frames = crashedFrames && crashedFrames.length && (!main.frames.length || flavor === 'apple') ? crashedFrames : main.frames;
  return {
    frames,
    threads,
    status: statusOf(tally),
    missing: [...tally.missing.values()],
    errorType,
    message,
    text: main.text,
    binaryImages: images,
  };
}
