import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { isZstd, xxh64, zstdDecompress, ZstdError } from '../src/telemetry/wire/zstd';

// Frames made by the reference zstd CLI; manifest.json records the size and sha256 of each decompressed result.
const dir = new URL('./fixtures/wire/zstd/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, dir));
const manifest = JSON.parse(fixture('manifest.json').toString('utf8')) as Record<string, { size: number; sha256: string } | string>;
const frames = Object.entries(manifest).filter((e): e is [string, { size: number; sha256: string }] => typeof e[1] === 'object');
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const nativeZstd = (zlib as unknown as { zstdDecompressSync?: (b: Uint8Array) => Buffer }).zstdDecompressSync;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof ZstdError) return err.code;
    throw err;
  }
  return 'ok';
}

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('zstd decoder', () => {
  it('covers every kind of frame the CLI writes', () => {
    expect(frames.map(([name]) => name).sort()).toEqual(['agent-payload.pb.zst', 'multi.zst', 'random.zst', 'small.l1.zst', 'small.l22.zst', 'small.long.zst', 'small.nocheck.zst', 'small.stream.zst', 'text.l19.zst', 'twosym.zst', 'zeros.zst']);
  });

  it.each(frames)('decodes %s exactly', (name, want) => {
    const out = zstdDecompress(fixture(name));
    expect(out.length).toBe(want.size);
    expect(sha256(out)).toBe(want.sha256);
  });

  it('concatenates frames and skips skippable frames', () => {
    const multi = fixture('multi.zst');
    const expected = Buffer.concat([zstdDecompress(fixture('twosym.zst')), zstdDecompress(fixture('random.zst'))]);
    expect(zstdDecompress(multi).equals(expected)).toBe(true);
    // A stream made only of a skippable frame is valid and empty.
    const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
    expect(isZstd(skippable)).toBe(true);
    expect(zstdDecompress(skippable).length).toBe(0);
  });

  it('rejects frames that need a dictionary as unsupported', () => {
    expect(codeOf(() => zstdDecompress(fixture('dictionary.zst')))).toBe('unsupported');
  });

  it('enforces the output limit before inflating', () => {
    const zeros = fixture('zeros.zst');
    expect(zeros.length).toBeLessThan(64);
    expect(codeOf(() => zstdDecompress(zeros, 1000))).toBe('too_large');
    expect(codeOf(() => zstdDecompress(zeros, 200_000 - 1))).toBe('too_large');
    expect(zstdDecompress(zeros, 200_000).length).toBe(200_000);
    // Without a declared content size (streamed), the limit applies while decoding.
    const stream = fixture('small.stream.zst');
    expect(codeOf(() => zstdDecompress(stream, 19_999))).toBe('too_large');
    expect(zstdDecompress(stream, 20_000).length).toBe(20_000);
  });

  it('verifies the content checksum', () => {
    const frame = Buffer.from(fixture('small.l1.zst'));
    frame[frame.length - 1] ^= 0x01;
    expect(() => zstdDecompress(frame)).toThrow(/checksum/);
    expect(codeOf(() => zstdDecompress(frame))).toBe('corrupt');
  });

  it('rejects empty, foreign and truncated input as corrupt', () => {
    expect(codeOf(() => zstdDecompress(Buffer.alloc(0)))).toBe('corrupt');
    const gz = zlib.gzipSync('hello');
    expect(isZstd(gz)).toBe(false);
    expect(codeOf(() => zstdDecompress(gz))).toBe('corrupt');
    const text = fixture('text.l19.zst');
    expect(isZstd(text)).toBe(true);
    for (const cut of [3, 4, 5, 9, 100, text.length >> 1, text.length - 5, text.length - 1]) expect(codeOf(() => zstdDecompress(text.subarray(0, cut)))).toBe('corrupt');
    // Trailing garbage after a valid frame is not silently ignored.
    expect(codeOf(() => zstdDecompress(Buffer.concat([fixture('twosym.zst'), Buffer.from('junk')])))).toBe('corrupt');
  });

  it('fails cleanly on corrupted input', () => {
    const next = rng(20261212);
    for (const name of ['text.l19.zst', 'small.l22.zst', 'agent-payload.pb.zst', 'small.nocheck.zst']) {
      const base = fixture(name);
      for (let i = 0; i < 150; i++) {
        const bad = Buffer.from(base);
        const flips = 1 + Math.floor(next() * 3);
        for (let f = 0; f < flips; f++) bad[Math.floor(next() * bad.length)] ^= 1 << Math.floor(next() * 8);
        // Either a clean ZstdError or (rarely, for a harmless flip) some output within the limit; never a crash or a hang.
        const code = codeOf(() => zstdDecompress(bad, 1 << 20));
        expect(['ok', 'corrupt', 'too_large', 'unsupported']).toContain(code);
      }
    }
  });

  it('computes XXH64 like the reference implementation', () => {
    expect(xxh64(Buffer.alloc(0)).toString(16)).toBe('ef46db3751d8e999');
    expect(xxh64(Buffer.from('a')).toString(16)).toBe('d24ec4f1a98c6e5b');
    expect(xxh64(Buffer.from('abc')).toString(16)).toBe('44bc2cf5ad770999');
  });

  it.skipIf(!nativeZstd)('matches the native zlib decoder', () => {
    for (const [name] of frames) expect(zstdDecompress(fixture(name)).equals(nativeZstd!(fixture(name)))).toBe(true);
  });
});
