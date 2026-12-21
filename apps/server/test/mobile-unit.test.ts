// Pure mobile building blocks: Datadog payload parsing, stack parsing for every platform, the symbol
// formats (source maps, R8, Mach-O, ELF, DWARF line tables, zip, multipart) and symbolication.
import { describe, expect, it } from 'vitest';
import { compareVersions, crashFreeRate, healthOf, type MobileFrame } from '../src/shared/mobile';
import { appStartFact, crashFact, normalizeDdEvent, parseDdRumPayload, viewFact } from '../src/telemetry/mobile/ddrum';
import { looksLikeDatadogSpans, parseDatadogSpans } from '../src/telemetry/mobile/ddspans';
import { buildDebugLine, lookupLine, parseDebugLine } from '../src/telemetry/mobile/dwarf';
import { buildElf, parseElf } from '../src/telemetry/mobile/elf';
import { crashFingerprint, normalizeErrorType } from '../src/telemetry/mobile/fingerprint';
import { regresses } from '../src/telemetry/mobile/issues';
import { buildFatMachO, buildMachO, CPU_X86_64, parseMachO } from '../src/telemetry/mobile/macho';
import { boundaryOf, buildMultipart, parseMultipart } from '../src/telemetry/mobile/multipart';
import { lookupAddress, type NativeSymbols } from '../src/telemetry/mobile/native';
import { R8Mapping } from '../src/telemetry/mobile/r8';
import { decodeVlq, encodeVlq, SourceMap } from '../src/telemetry/mobile/sourcemap';
import { flavorOf, parseAppleFrames, parseDartTrace, parseJsFrames, parseJvmSections, parseNdkFrames, type SymbolResolver, symbolicateCrash } from '../src/telemetry/mobile/stack';
import { extractSymbols } from '../src/telemetry/mobile/symbols';
import { readZip, writeZip } from '../src/telemetry/mobile/zip';
import { ACME_TEXT as TEXT, ACME_UUID as UUID, acmeDsym, androidCrash, appleCrash, bundleMap, ddSession, IPHONE, PIXEL, R8_MAPPING } from './mobile-helpers';

const DEBUG_ID = UUID.replace(/-/g, '');
const BUILD_ID = '0123456789abcdef0123456789abcdef01234567';

function resolverFor(opts: { native?: NativeSymbols[]; r8?: string; maps?: Record<string, string> }): SymbolResolver {
  return {
    async native(q) {
      return (opts.native ?? []).find((n) => n.format === q.format && (!q.debugId || n.debugId === q.debugId)) ?? null;
    },
    async r8() {
      return opts.r8 ? new R8Mapping(opts.r8) : null;
    },
    async sourcemap(q) {
      const map = opts.maps?.[q.file.replace(/^.*\//, '')];
      return map ? new SourceMap(map) : null;
    },
  };
}

const imagesOf = (crash: ReturnType<typeof appleCrash>) =>
  crash.binary_images.map((b) => ({ name: b.name, uuid: b.uuid, arch: b.arch, loadAddress: b.load_address, maxAddress: b.max_address, isSystem: b.is_system }));

describe('Datadog RUM payloads', () => {
  const s = ddSession({ ...IPHONE, service: 'acme-ios', version: '4.12.0', build: '412', userId: 'u1' });

  it('parses newline-delimited JSON and JSON arrays, counting bad lines', () => {
    const events = [s.view(Date.now()), s.tap(Date.now(), 'Buy')];
    const nd = parseDdRumPayload(Buffer.from(`${JSON.stringify(events[0])}\n\n{oops\n${JSON.stringify(events[1])}\n`));
    expect(nd.events).toHaveLength(2);
    expect(nd.invalid).toBe(1);
    expect(parseDdRumPayload(Buffer.from(JSON.stringify(events))).events).toHaveLength(2);
    expect(parseDdRumPayload(Buffer.from('not json')).events).toHaveLength(0);
  });

  it('normalizes the common fields and takes defaults from ddtags', () => {
    const raw = s.view(1_700_000_000_000);
    delete raw.service;
    const e = normalizeDdEvent(raw, { source: 'android', tags: 'service:acme-ios,env:prod,sdk_version:2.9.0' });
    expect(e).toMatchObject({ type: 'view', ts: 1_700_000_000_000, source: 'ios', service: 'acme-ios', env: 'prod', version: '4.12.0', build: '412', os: 'iOS', deviceModel: 'iPhone15,2', userId: 'u1', arch: 'arm64e' });
    expect(normalizeDdEvent({ type: 'view' })).toBe('view: missing "date"');
    expect(normalizeDdEvent({ type: 'view', date: 1, session: { id: 'x' } })).toMatch(/session\.id/);
  });

  it('extracts view vitals, app starts and crash facts', () => {
    const view = normalizeDdEvent(s.view(1_700_000_000_000, { frozen_frame: { count: 3 }, crash: { count: 1 } }));
    expect(typeof view !== 'string' && viewFact(view)).toMatchObject({ timeSpentMs: 20_000, loadingTimeMs: 300, frozenFrames: 3, crashCount: 1, refreshRateAvg: 59.5 });
    const start = normalizeDdEvent(s.appStart(1_700_000_000_000, 850));
    expect(typeof start !== 'string' && appStartFact(start)).toMatchObject({ startType: 'cold', durationMs: 850 });
    const ttid = normalizeDdEvent({ ...s.tap(1, 'x'), type: 'vital', vital: { type: 'app_launch', app_launch_metric: 'ttid', duration: 400e6, startup_type: 'warm_start' } });
    expect(typeof ttid !== 'string' && appStartFact(ttid)).toMatchObject({ startType: 'warm', durationMs: 400 });

    const crash = normalizeDdEvent(s.crash(1_700_000_000_000, appleCrash({ uuid: UUID, offsets: [0x4004] })));
    const fact = typeof crash !== 'string' ? crashFact(crash) : null;
    expect(fact).toMatchObject({ kind: 'crash', fatal: true, platform: 'ios', sourceType: 'ios', errorType: 'EXC_BAD_ACCESS (SIGSEGV)' });
    expect(fact!.threads).toHaveLength(2);
    expect(fact!.binaryImages[0]).toMatchObject({ name: 'AcmeShop', uuid: UUID, arch: 'arm64', isSystem: false });
    expect(fact!.state).toMatchObject({ connectivity: 'connected', network: ['wifi'] });

    const anr = normalizeDdEvent(ddSession(PIXEL).anr(1, 'main thread'));
    expect(typeof anr !== 'string' && crashFact(anr)).toMatchObject({ kind: 'anr', fatal: false, errorType: 'ANR' });
    // The Android SDK sends its internal exception class as the ANR type.
    const rawAnr = ddSession(PIXEL).anr(1, 'main thread');
    const sdkAnr = normalizeDdEvent({ ...rawAnr, error: { ...rawAnr.error, type: 'com.datadog.android.rum.internal.anr.ANRException' } });
    expect(typeof sdkAnr !== 'string' && crashFact(sdkAnr)).toMatchObject({ kind: 'anr', errorType: 'ANR' });
    const hang = normalizeDdEvent(s.hang(1, 'main thread'));
    expect(typeof hang !== 'string' && crashFact(hang)).toMatchObject({ kind: 'app_hang', state: { freezeMs: 3000 } });
    const handled = normalizeDdEvent(s.error(1, 'Timeout'));
    expect(typeof handled !== 'string' && crashFact(handled)).toBeNull();
  });
});

describe('stack parsing', () => {
  it('detects the stack flavor', () => {
    expect(flavorOf('ios', '')).toBe('apple');
    expect(flavorOf('android', androidCrash().stack)).toBe('jvm');
    expect(flavorOf('android', '#00 pc 0001a2b4  /data/app/lib/arm64/libacme.so')).toBe('ndk');
    expect(flavorOf('ndk', '')).toBe('ndk');
    expect(flavorOf('flutter', '')).toBe('dart');
    expect(flavorOf('react-native', '')).toBe('js');
    expect(flavorOf(null, '0   AcmeShop    0x0000000104a34004 0x104a30000 + 16388')).toBe('apple');
  });

  it('parses Apple frames with load-address offsets or symbol names', () => {
    const frames = parseAppleFrames(appleCrash({ uuid: UUID, offsets: [0x4004, 0x5008] }).stack);
    expect(frames).toHaveLength(3);
    expect(frames[0]).toMatchObject({ module: 'AcmeShop', offset: 0x4004, inApp: true, function: null });
    expect(frames[2]).toMatchObject({ module: 'UIKitCore', function: '-[UIApplication sendAction:to:from:forEvent:]', inApp: false });
  });

  it('parses JVM sections with causes', () => {
    const sections = parseJvmSections(`${androidCrash().stack}\nCaused by: java.io.IOException: disk full\n\tat a.e.b(SourceFile:3)\n\t... 4 more`);
    expect(sections.map((s) => [s.type, s.causedBy])).toEqual([
      ['java.lang.IllegalStateException', false],
      ['java.io.IOException', true],
    ]);
    expect(sections[0]!.frames[0]).toMatchObject({ function: 'a.b.a', file: 'SourceFile', line: 12, inApp: true });
    expect(sections[0]!.frames[2]).toMatchObject({ function: 'android.view.View.performClick', inApp: false });
  });

  it('parses NDK tombstone frames with build ids', () => {
    const frames = parseNdkFrames(
      [
        `#00 pc 000000000001a2b4  /data/app/~~a1/com.acme.shop-1/lib/arm64/libacme.so (crash_handler+20) (BuildId: ${BUILD_ID})`,
        '#01 pc 00000000000a1b2c  /apex/com.android.runtime/lib64/bionic/libc.so (abort+164)',
      ].join('\n'),
    );
    expect(frames[0]).toMatchObject({ module: 'libacme.so', offset: 0x1a2b4, function: 'crash_handler', buildId: BUILD_ID, inApp: true });
    expect(frames[1]).toMatchObject({ module: 'libc.so', inApp: false });
  });

  it('parses React Native (Hermes and JSC) and Dart traces', () => {
    const js = parseJsFrames('TypeError: undefined is not an object\n    at submitOrder (index.android.bundle:1:100)\n    at anonymous (node_modules/react-native/Libraries/Core.js:5:3)');
    expect(js[0]).toMatchObject({ function: 'submitOrder', file: 'index.android.bundle', line: 1, column: 100, inApp: true });
    expect(js[1]!.inApp).toBe(false);
    expect(parseJsFrames('submitOrder@main.jsbundle:1:200')[0]).toMatchObject({ function: 'submitOrder', file: 'main.jsbundle', line: 1, column: 200 });

    const dart = parseDartTrace('#0      CartModel.checkout (package:acme_shop/cart.dart:42:7)\n#1      _rootRun (dart:async/zone.dart:1399:13)');
    expect(dart.obfuscated).toBe(false);
    expect(dart.frames[0]).toMatchObject({ function: 'CartModel.checkout', file: 'package:acme_shop/cart.dart', line: 42, inApp: true });
    expect(dart.frames[1]!.inApp).toBe(false);

    const obfuscated = parseDartTrace(
      [
        '*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***',
        'pid: 1, tid: 2, name 1.ui',
        'os: android arch: arm64 comp: yes sim: no',
        "build_id: 'f00dfeedf00dfeedf00dfeedf00dfeed'",
        'isolate_dso_base: 7000000000, vm_dso_base: 7000000000',
        '    #00 abs 0000007000123456 virt 0000000000123456 _kDartIsolateSnapshotInstructions+0x56',
      ].join('\n'),
    );
    expect(obfuscated).toMatchObject({ obfuscated: true, buildId: 'f00dfeedf00dfeedf00dfeedf00dfeed', arch: 'arm64' });
    expect(obfuscated.frames[0]).toMatchObject({ virt: 0x123456 });
  });
});

describe('symbol formats', () => {
  it('decodes source maps, with the original source around the line', () => {
    expect(decodeVlq(encodeVlq([105, 1, -10, 0, 1]))).toEqual([105, 1, -10, 0, 1]);
    const map = new SourceMap(bundleMap());
    const pos = map.lookup(1, 100);
    expect(pos).toMatchObject({ source: 'src/state/Cart.ts', line: 52, column: 10, name: 'cart' });
    expect(pos!.context).toMatchObject({ startLine: 49, line: "  if (!cart.items.length) throw new TypeError('x is undefined');" });
    const call = map.lookup(1, 210);
    expect(call).toMatchObject({ source: 'src/screens/Checkout.tsx', line: 42, column: 10, name: 'submitOrder' });
    expect(call!.context).toBeUndefined();
    expect(map.lookup(2, 1)).toBeNull();
  });

  it('deobfuscates R8 frames, including inlined calls', () => {
    const m = new R8Mapping(R8_MAPPING);
    expect(m.mapId).toBe('5b3fa1c');
    expect(m.originalClass('a.d')).toBe('com.acme.shop.PaymentDeclinedException');
    expect(m.deobfuscateFrame('a.b', 'a', 12, 'SourceFile')).toEqual([{ className: 'com.acme.shop.cart.CartRepository', method: 'checkout', file: 'CartRepository.kt', line: 51, inlined: false }]);
    expect(m.deobfuscateFrame('a.b', 'a', 6, 'SourceFile')).toEqual([
      { className: 'com.acme.shop.cart.CartRepository', method: 'validate', file: 'CartRepository.kt', line: 88, inlined: true },
      { className: 'com.acme.shop.cart.CartRepository', method: 'checkout', file: 'CartRepository.kt', line: 45, inlined: false },
    ]);
    expect(m.deobfuscateFrame('x.y', 'z', 1, null)).toBeNull();
    expect(m.deobfuscateText('a.d: declined')).toBe('com.acme.shop.PaymentDeclinedException: declined');
  });

  it('reads Mach-O symbols, LC_UUID and DWARF line tables, thin and universal', () => {
    const [info] = parseMachO(acmeDsym(), { name: 'AcmeShop' });
    expect(info).toMatchObject({ format: 'macho', debugId: DEBUG_ID, arch: 'arm64', textVmaddr: TEXT, name: 'AcmeShop' });
    expect(lookupAddress(info!, TEXT + 0x4004)).toMatchObject({ function: '-[CheckoutViewController submitOrder:]', file: '/src/AcmeShop/Checkout/CheckoutViewController.m', line: 42 });
    expect(lookupAddress(info!, TEXT + 0x4012)).toMatchObject({ line: 47 });
    expect(lookupAddress(info!, TEXT + 0x5008)).toMatchObject({ function: 'cart_total', file: '/src/AcmeShop/Cart/Cart.m', line: 120 });

    const x86 = buildMachO({ uuid: '11111111-2222-3333-4444-555555555555', cputype: CPU_X86_64, cpusubtype: 3, textVmaddr: TEXT, symbols: [{ name: 'main', addr: TEXT + 0x100 }] });
    expect(parseMachO(buildFatMachO([acmeDsym(), x86])).map((s) => s.arch).sort()).toEqual(['arm64', 'x86_64']);
    expect(() => parseMachO(Buffer.from('not a mach-o file'))).toThrow();
  });

  it('reads ELF symbols, the GNU build id and .debug_line', () => {
    const elf = buildElf({
      buildId: BUILD_ID,
      symbols: [
        { name: 'crash_handler', addr: 0x1a2a0, size: 0x40 },
        { name: 'Java_com_acme_shop_Native_run', addr: 0x1a300, size: 0x80 },
      ],
      debugLine: buildDebugLine(['/src/native/crash.cpp'], [{ addr: 0x1a2a0, file: 0, line: 17 }], 0x1a400),
    });
    const info = parseElf(elf, { name: 'libacme.so' });
    expect(info).toMatchObject({ format: 'elf', debugId: BUILD_ID, name: 'libacme.so' });
    expect(lookupAddress(info, 0x1a2b4)).toMatchObject({ function: 'crash_handler', file: '/src/native/crash.cpp', line: 17 });
    expect(lookupAddress(info, 0x1a310)).toMatchObject({ function: 'Java_com_acme_shop_Native_run' });
    expect(lookupAddress(info, 0x10)).toBeNull();
  });

  it('decodes DWARF line programs', () => {
    const table = parseDebugLine({ debugLine: buildDebugLine(['a.c', 'b.c'], [{ addr: 0x1000, file: 0, line: 10 }, { addr: 0x1010, file: 1, line: 20 }], 0x1100) });
    expect(lookupLine(table, 0x1008)).toEqual({ file: 'a.c', line: 10 });
    expect(lookupLine(table, 0x10ff)).toEqual({ file: 'b.c', line: 20 });
    expect(lookupLine(table, 0x1100)).toBeNull();
  });

  it('round-trips zip archives and finds the dSYM inside', () => {
    const zip = writeZip([
      { name: 'AcmeShop.app.dSYM/Contents/Info.plist', data: '<plist/>' },
      { name: 'AcmeShop.app.dSYM/Contents/Resources/DWARF/AcmeShop', data: acmeDsym() },
    ]);
    const entries = readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(['AcmeShop.app.dSYM/Contents/Info.plist', 'AcmeShop.app.dSYM/Contents/Resources/DWARF/AcmeShop']);
    expect(entries[1]!.read().equals(acmeDsym())).toBe(true);
    const extracted = extractSymbols(zip, { kind: null });
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({ kind: 'macho', debugId: DEBUG_ID, arch: 'arm64', name: 'AcmeShop', platform: 'ios' });
    expect(extractSymbols(Buffer.from(R8_MAPPING), {})[0]).toMatchObject({ kind: 'r8', debugId: '5b3fa1c', platform: 'android' });
  });

  it('parses multipart bodies with binary parts', () => {
    const bytes = [0, 1, 2, 13, 10, 45, 45, 13, 10];
    const { body, contentType } = buildMultipart([
      { name: 'event', contentType: 'application/json', data: '{"type":"js_sourcemap"}' },
      { name: 'source_map', filename: 'main.js.map', data: Buffer.from(bytes) },
    ]);
    const parts = parseMultipart(body, boundaryOf(contentType)!);
    expect(parts.map((p) => [p.name, p.filename, p.contentType])).toEqual([
      ['event', null, 'application/json'],
      ['source_map', 'main.js.map', null],
    ]);
    expect([...parts[1]!.data]).toEqual(bytes);
  });

  it('rejects files that are not symbols', () => {
    expect(() => extractSymbols(Buffer.alloc(0), {})).toThrow(/empty/);
    expect(() => extractSymbols(Buffer.from('hello world'), {})).toThrow(/Unrecognized/);
    expect(() => extractSymbols(Buffer.alloc(2048, 1), {}, 1024)).toThrow(/limited/);
  });
});

describe('symbolication', () => {
  it('symbolicates Apple frames through the binary image UUID', async () => {
    const [dsym] = parseMachO(acmeDsym(), { name: 'AcmeShop' });
    const crash = appleCrash({ uuid: UUID, offsets: [0x4004, 0x5009] });
    const res = await symbolicateCrash({ sourceType: 'ios', stack: crash.stack, threads: crash.threads, binaryImages: imagesOf(crash) }, resolverFor({ native: [dsym!] }));
    expect(res.status).toBe('full');
    expect(res.frames[0]).toMatchObject({ function: '-[CheckoutViewController submitOrder:]', line: 42, symbolicated: true, inApp: true });
    // Return addresses (frames after the first) look up the call instruction (address - 1).
    expect(res.frames[1]).toMatchObject({ function: 'cart_total', line: 120 });
    expect(res.frames[2]).toMatchObject({ module: 'UIKitCore', inApp: false });
    expect(res.binaryImages.find((b) => b.name === 'AcmeShop')?.symbolicated).toBe(true);
    expect(res.threads.map((t) => t.crashed)).toEqual([true, false]);
    expect(res.text).toContain('-[CheckoutViewController submitOrder:]');
  });

  it('reports the missing dSYM and leaves system frames alone', async () => {
    const crash = appleCrash({ uuid: UUID, offsets: [0x4004] });
    const res = await symbolicateCrash({ sourceType: 'ios', stack: crash.stack, binaryImages: [{ name: 'AcmeShop', uuid: UUID, arch: 'arm64', loadAddress: '0x104a30000', maxAddress: null, isSystem: false }] }, resolverFor({}));
    expect(res.status).toBe('missing');
    expect(res.missing).toEqual([{ kind: 'macho', name: 'AcmeShop', debugId: DEBUG_ID, arch: 'arm64', version: null, build: null }]);
    expect(res.frames[1]).toMatchObject({ module: 'UIKitCore', inApp: false });
  });

  it('deobfuscates Android crashes with the R8 mapping', async () => {
    const res = await symbolicateCrash({ sourceType: 'android', stack: androidCrash({ lines: [6, 30] }).stack, buildId: 'build-1' }, resolverFor({ r8: R8_MAPPING }));
    expect(res.status).toBe('full');
    expect(res.frames.slice(0, 3).map((f) => [f.function, f.file, f.line, !!f.inlined])).toEqual([
      ['com.acme.shop.cart.CartRepository.validate', 'CartRepository.kt', 88, true],
      ['com.acme.shop.cart.CartRepository.checkout', 'CartRepository.kt', 45, false],
      ['com.acme.shop.cart.CheckoutButton.onClick', 'CheckoutButton.kt', 39, false],
    ]);
    expect(res.text).toContain('at com.acme.shop.cart.CartRepository.validate(CartRepository.kt:88)');

    const declined = await symbolicateCrash({ sourceType: 'android', stack: 'a.d: Card declined\n\tat a.b.a(SourceFile:12)' }, resolverFor({ r8: R8_MAPPING }));
    expect(declined).toMatchObject({ errorType: 'com.acme.shop.PaymentDeclinedException', message: 'Card declined' });
    const missing = await symbolicateCrash({ sourceType: 'android', stack: androidCrash().stack }, resolverFor({}));
    expect(missing.status).toBe('missing');
    expect(missing.missing[0]?.kind).toBe('r8');
  });

  it('symbolicates NDK frames by build id', async () => {
    const so = parseElf(buildElf({ buildId: BUILD_ID, symbols: [{ name: 'crash_handler', addr: 0x1a2a0, size: 0x40 }] }), { name: 'libacme.so' });
    const res = await symbolicateCrash(
      {
        sourceType: 'ndk',
        stack: `#00 pc 000000000001a2b4  /data/app/~~a1/com.acme.shop-1/lib/arm64/libacme.so (BuildId: ${BUILD_ID})\n#01 pc 00000000000a1b2c  /apex/com.android.runtime/lib64/bionic/libc.so (abort+164)`,
      },
      resolverFor({ native: [so] }),
    );
    expect(res.status).toBe('full');
    expect(res.frames[0]).toMatchObject({ function: 'crash_handler', module: 'libacme.so', symbolicated: true });
    expect(res.frames[1]).toMatchObject({ function: 'abort', inApp: false });
  });

  it('symbolicates React Native frames, naming each from its caller', async () => {
    const res = await symbolicateCrash(
      { sourceType: 'react-native', stack: 'TypeError: x is undefined\n    at a (index.android.bundle:1:100)\n    at b (index.android.bundle:1:205)' },
      resolverFor({ maps: { 'index.android.bundle': bundleMap() } }),
    );
    expect(res.status).toBe('full');
    expect(res.frames.map((f) => [f.function, f.file, f.line])).toEqual([
      ['submitOrder', 'src/state/Cart.ts', 52],
      ['b', 'src/screens/Checkout.tsx', 42],
    ]);
    expect(res.frames[0]!.context?.line).toContain('throw new TypeError');

    // The same crash from the iOS bundle groups with the Android one once both are mapped.
    const ios = await symbolicateCrash(
      { sourceType: 'react-native', stack: 'TypeError: x is undefined\n    at a (main.jsbundle:1:100)\n    at b (main.jsbundle:1:205)' },
      resolverFor({ maps: { 'main.jsbundle': bundleMap() } }),
    );
    const key = (frames: MobileFrame[]) => crashFingerprint({ kind: 'crash', errorType: 'TypeError', message: 'x is undefined', frames }).fingerprint;
    expect(key(ios.frames)).toBe(key(res.frames));

    const missing = await symbolicateCrash({ sourceType: 'react-native', stack: '    at a (index.android.bundle:1:100)' }, resolverFor({}));
    expect(missing).toMatchObject({ status: 'missing', missing: [{ kind: 'sourcemap', name: 'index.android.bundle' }] });
  });

  it('leaves readable Dart traces alone and reports missing Flutter symbols', async () => {
    const plain = await symbolicateCrash({ sourceType: 'flutter', stack: '#0      CartModel.checkout (package:acme_shop/cart.dart:42:7)' }, resolverFor({}));
    expect(plain.status).toBe('not_needed');
    expect(plain.frames[0]).toMatchObject({ function: 'CartModel.checkout', line: 42 });
    const obfuscated = await symbolicateCrash({ sourceType: 'flutter', stack: "build_id: 'f00dfeedf00dfeedf00dfeedf00dfeed'\n    #00 abs 0000007000123456 virt 0000000000123456 _kDartIsolateSnapshotInstructions+0x56" }, resolverFor({}));
    expect(obfuscated).toMatchObject({ status: 'missing', missing: [{ kind: 'elf', debugId: 'f00dfeedf00dfeedf00dfeedf00dfeed' }] });
  });
});

describe('grouping and release health math', () => {
  const frames = (fns: string[]): MobileFrame[] => fns.map((f) => ({ function: f, file: null, line: null, column: null, module: 'AcmeShop', inApp: true }));

  it('fingerprints by error type and in-app frames, ignoring messages', () => {
    const a = crashFingerprint({ kind: 'crash', errorType: 'EXC_BAD_ACCESS (SIGSEGV)', message: 'at 0x10', frames: frames(['-[A b]', 'c']) });
    const b = crashFingerprint({ kind: 'crash', errorType: 'EXC_BAD_ACCESS (SIGSEGV)', message: 'at 0x99', frames: frames(['-[A b]', 'c']) });
    const c = crashFingerprint({ kind: 'crash', errorType: 'EXC_BAD_ACCESS (SIGSEGV)', message: 'at 0x10', frames: frames(['-[A d]', 'c']) });
    const anr = crashFingerprint({ kind: 'anr', errorType: 'EXC_BAD_ACCESS (SIGSEGV)', message: 'at 0x10', frames: frames(['-[A b]', 'c']) });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);
    expect(a.fingerprint).not.toBe(anr.fingerprint);
    expect(a.culprit).toBe('-[A b] (AcmeShop)');
    expect(crashFingerprint({ kind: 'crash', errorType: 'X', message: '', frames: frames(['a']), custom: 'checkout' }).fingerprint).toBe(crashFingerprint({ kind: 'anr', errorType: 'Y', message: '', frames: [], custom: 'checkout' }).fingerprint);
    expect(normalizeErrorType('SIGABRT (#0)')).toBe('SIGABRT');
  });

  it('regresses resolved issues only in the fixed version or later', () => {
    const resolved = { status: 'resolved', resolvedAt: new Date(1000), resolvedInVersion: '4.12.1' };
    expect(regresses(resolved, new Date(2000), '4.12.0')).toBe(false);
    expect(regresses(resolved, new Date(2000), '4.12.1')).toBe(true);
    expect(regresses(resolved, new Date(2000), '4.13.0')).toBe(true);
    expect(regresses({ ...resolved, resolvedInVersion: null }, new Date(2000), '4.12.0')).toBe(true);
    expect(regresses({ ...resolved, resolvedInVersion: null }, new Date(500), '4.12.0')).toBe(false);
    expect(regresses({ status: 'open', resolvedAt: null, resolvedInVersion: null }, new Date(2000), '4.12.0')).toBe(false);
  });

  it('computes crash-free rates, health and version order', () => {
    expect(crashFreeRate(0, 0)).toBeNull();
    expect(crashFreeRate(1000, 13)).toBeCloseTo(98.7);
    expect(healthOf(98.7, 1000)).toBe('degraded');
    expect(healthOf(99.9, 1000)).toBe('healthy');
    expect(healthOf(90, 1000)).toBe('failing');
    expect(healthOf(90, 5)).toBe('insufficient');
    expect(['4.12.10', '4.12.9', '4.2.0', '4.12.1'].sort(compareVersions)).toEqual(['4.2.0', '4.12.1', '4.12.9', '4.12.10']);
  });
});

describe('Datadog mobile spans', () => {
  it('tells Datadog span envelopes from Zipkin JSON and converts them', () => {
    const startNs = 1_700_000_000_000 * 1e6;
    const envelope = {
      spans: [
        {
          trace_id: 'aaaaaaaaaaaaaaaa',
          span_id: 'bbbbbbbbbbbbbbbb',
          parent_id: '0',
          name: 'urlsession.request',
          resource: 'GET /cart',
          service: 'acme-ios',
          type: 'http',
          start: startNs,
          duration: 120e6,
          error: 0,
          meta: { 'http.status_code': '200', 'http.method': 'GET', '_dd.source': 'ios' },
          metrics: { _top_level: 1 },
        },
      ],
      env: 'prod',
    };
    const buf = Buffer.from(JSON.stringify(envelope));
    expect(looksLikeDatadogSpans(buf)).toBe(true);
    expect(looksLikeDatadogSpans(Buffer.from(JSON.stringify([{ traceId: 'a', id: 'b', name: 'x', timestamp: 1, localEndpoint: { serviceName: 's' } }])))).toBe(false);
    const c = parseDatadogSpans(buf, { source: 'ios' });
    expect(c.invalid).toBe(0);
    expect(c.records).toHaveLength(1);
    expect(c.records[0]).toMatchObject({ traceId: `${'0'.repeat(16)}aaaaaaaaaaaaaaaa`, service: 'acme-ios', name: 'urlsession.request', resource: 'GET /cart', env: 'prod', kind: 'client', status: 'unset', durationUs: 120_000 });
    expect(c.records[0]!.resourceAttributes['telemetry.sdk.language']).toBe('ios');
  });
});
