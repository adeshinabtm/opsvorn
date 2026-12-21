// Visual regression for `assert_visual` steps: a small PNG codec (8-bit, non-interlaced, which is
// what Chromium writes) and a pixel comparison that ignores anti-aliasing and faint color noise.
// Pure Node (zlib only), so it runs the same on the server and on private-location runners.
import zlib from 'node:zlib';

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row after row. */
  data: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Larger images are refused: 25 megapixels is far beyond any viewport or element screenshot. */
const MAX_PIXELS = 25_000_000;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bufs: Buffer[]): number {
  let c = 0xffffffff;
  for (const b of bufs) for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Width and height from the header, without decoding (null when this is not a PNG). */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(SIGNATURE) || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decodes an 8-bit, non-interlaced PNG (grayscale, RGB, palette, with or without alpha) to RGBA. */
export function decodePng(buf: Buffer): RgbaImage {
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG image');
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Buffer | null = null;
  let alphaTable: Buffer | null = null;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (data.length !== len) throw new Error('Truncated PNG image');
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') alphaTable = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const channels = CHANNELS[colorType];
  if (!width || !height || channels === undefined) throw new Error('Unsupported PNG image');
  if (depth !== 8 || interlace !== 0) throw new Error('Only 8-bit, non-interlaced PNG images can be compared');
  if (width * height > MAX_PIXELS) throw new Error(`The image is too large to compare (${width}×${height})`);
  if (colorType === 3 && !palette) throw new Error('PNG palette missing');

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error('Truncated PNG image data');
  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const out = y * stride;
    const prev = out - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x]!;
      const left = x >= channels ? rows[out + x - channels]! : 0;
      const up = y > 0 ? rows[prev + x]! : 0;
      const upLeft = y > 0 && x >= channels ? rows[prev + x - channels]! : 0;
      let r: number;
      switch (filter) {
        case 0:
          r = v;
          break;
        case 1:
          r = v + left;
          break;
        case 2:
          r = v + up;
          break;
        case 3:
          r = v + ((left + up) >> 1);
          break;
        case 4:
          r = v + paeth(left, up, upLeft);
          break;
        default:
          throw new Error(`Invalid PNG filter ${filter}`);
      }
      rows[out + x] = r & 0xff;
    }
  }

  const data = new Uint8Array(width * height * 4);
  for (let p = 0, s = 0; p < width * height; p++, s += channels) {
    const o = p * 4;
    switch (colorType) {
      case 0:
        data[o] = data[o + 1] = data[o + 2] = rows[s]!;
        data[o + 3] = 255;
        break;
      case 2:
        data[o] = rows[s]!;
        data[o + 1] = rows[s + 1]!;
        data[o + 2] = rows[s + 2]!;
        data[o + 3] = 255;
        break;
      case 3: {
        const i = rows[s]!;
        data[o] = palette![i * 3] ?? 0;
        data[o + 1] = palette![i * 3 + 1] ?? 0;
        data[o + 2] = palette![i * 3 + 2] ?? 0;
        data[o + 3] = alphaTable && i < alphaTable.length ? alphaTable[i]! : 255;
        break;
      }
      case 4:
        data[o] = data[o + 1] = data[o + 2] = rows[s]!;
        data[o + 3] = rows[s + 1]!;
        break;
      default:
        data[o] = rows[s]!;
        data[o + 1] = rows[s + 1]!;
        data[o + 2] = rows[s + 2]!;
        data[o + 3] = rows[s + 3]!;
    }
  }
  return { width, height, data };
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32([head.subarray(4), data]), 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * Encodes RGBA as a PNG. Each row uses the filter with the smallest sum of absolute values unless
 * `filter` forces one (0 none, 1 sub, 2 up, 3 average, 4 paeth).
 */
export function encodePng(img: RgbaImage, opts: { filter?: 0 | 1 | 2 | 3 | 4 } = {}): Buffer {
  const { width, height, data } = img;
  const stride = width * 4;
  const out = Buffer.alloc(height * (stride + 1));
  const line = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const filters = opts.filter === undefined ? [0, 1, 2, 3, 4] : [opts.filter];
    let bestSum = Infinity;
    for (const f of filters) {
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const v = data[row + x]!;
        const left = x >= 4 ? data[row + x - 4]! : 0;
        const up = y > 0 ? data[row - stride + x]! : 0;
        const upLeft = y > 0 && x >= 4 ? data[row - stride + x - 4]! : 0;
        const pred = f === 0 ? 0 : f === 1 ? left : f === 2 ? up : f === 3 ? (left + up) >> 1 : paeth(left, up, upLeft);
        const b = (v - pred) & 0xff;
        line[x] = b;
        sum += b < 128 ? b : 256 - b;
      }
      if (sum < bestSum) {
        bestSum = sum;
        out[y * (stride + 1)] = f;
        line.copy(out, y * (stride + 1) + 1);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(out)), chunk('IEND', Buffer.alloc(0))]);
}

// ------------------------------------------------------------------ comparison

/** Largest YIQ distance between two colors (black and white). */
const MAX_YIQ_DELTA = 35215;

export interface CompareOptions {
  /** Per-pixel color sensitivity, 0 (exact) to 1 (anything matches). Default 0.1. */
  colorTolerance?: number;
}

export interface VisualComparison {
  /** Share of the pixels that changed (1 when the sizes differ). */
  ratio: number;
  changed: number;
  total: number;
  /** Pixels that differ only by anti-aliasing (not counted). */
  antialiased: number;
  /** Changed pixels in rose and anti-aliasing in yellow over a faded copy of the current image (null when the sizes differ). */
  diff: RgbaImage | null;
  /** Why the images could not be compared pixel by pixel. */
  mismatch?: string;
}

function blend(c: number, a: number): number {
  return 255 + ((c - 255) * a) / 255;
}

function yiqDelta(a: Uint8Array, i: number, b: Uint8Array, j: number): number {
  if (a[i] === b[j] && a[i + 1] === b[j + 1] && a[i + 2] === b[j + 2] && a[i + 3] === b[j + 3]) return 0;
  const aa = a[i + 3]!;
  const ba = b[j + 3]!;
  const r1 = blend(a[i]!, aa);
  const g1 = blend(a[i + 1]!, aa);
  const b1 = blend(a[i + 2]!, aa);
  const r2 = blend(b[j]!, ba);
  const g2 = blend(b[j + 1]!, ba);
  const b2 = blend(b[j + 2]!, ba);
  const dy = 0.29889531 * (r1 - r2) + 0.58662247 * (g1 - g2) + 0.11448223 * (b1 - b2);
  const di = 0.59597799 * (r1 - r2) - 0.2741761 * (g1 - g2) - 0.32180189 * (b1 - b2);
  const dq = 0.21147017 * (r1 - r2) - 0.52261711 * (g1 - g2) + 0.31114694 * (b1 - b2);
  return 0.5053 * dy * dy + 0.299 * di * di + 0.1957 * dq * dq;
}

function brightness(d: Uint8Array, i: number): number {
  const a = d[i + 3]!;
  return 0.29889531 * blend(d[i]!, a) + 0.58662247 * blend(d[i + 1]!, a) + 0.11448223 * blend(d[i + 2]!, a);
}

const onBorder = (img: RgbaImage, x: number, y: number) => x === 0 || y === 0 || x === img.width - 1 || y === img.height - 1;

/** True when the pixel has three or more identical neighbors: it sits in a flat area. */
function flat(img: RgbaImage, x: number, y: number): boolean {
  const d = img.data;
  const i = (y * img.width + x) * 4;
  let same = onBorder(img, x, y) ? 1 : 0;
  for (let yy = Math.max(0, y - 1); yy <= Math.min(img.height - 1, y + 1); yy++) {
    for (let xx = Math.max(0, x - 1); xx <= Math.min(img.width - 1, x + 1); xx++) {
      if (xx === x && yy === y) continue;
      const j = (yy * img.width + xx) * 4;
      if (d[i] === d[j] && d[i + 1] === d[j + 1] && d[i + 2] === d[j + 2] && d[i + 3] === d[j + 3] && ++same > 2) return true;
    }
  }
  return false;
}

/**
 * Anti-aliasing, after Vysniauskas' intensity slope detector (2009): an edge pixel lies between a
 * darker and a brighter neighbor, has at most two neighbors of its own brightness, and the darkest or
 * the brightest neighbor sits in a flat area of both images. Solid strokes never qualify, so a changed
 * word or digit still counts.
 */
function antialiased(img: RgbaImage, other: RgbaImage, x: number, y: number): boolean {
  const i = (y * img.width + x) * 4;
  const center = brightness(img.data, i);
  let same = onBorder(img, x, y) ? 1 : 0;
  let darkest = 0;
  let brightest = 0;
  let dark: [number, number] = [0, 0];
  let bright: [number, number] = [0, 0];
  for (let yy = Math.max(0, y - 1); yy <= Math.min(img.height - 1, y + 1); yy++) {
    for (let xx = Math.max(0, x - 1); xx <= Math.min(img.width - 1, x + 1); xx++) {
      if (xx === x && yy === y) continue;
      const delta = brightness(img.data, (yy * img.width + xx) * 4) - center;
      if (delta === 0) {
        if (++same > 2) return false;
      } else if (delta < darkest) {
        darkest = delta;
        dark = [xx, yy];
      } else if (delta > brightest) {
        brightest = delta;
        bright = [xx, yy];
      }
    }
  }
  if (darkest === 0 || brightest === 0) return false;
  return (flat(img, ...dark) && flat(other, ...dark)) || (flat(img, ...bright) && flat(other, ...bright));
}

/** Compares a baseline with the current image, pixel by pixel. */
export function compareImages(baseline: RgbaImage, current: RgbaImage, opts: CompareOptions = {}): VisualComparison {
  const total = current.width * current.height;
  if (baseline.width !== current.width || baseline.height !== current.height) {
    return {
      ratio: 1,
      changed: total,
      total,
      antialiased: 0,
      diff: null,
      mismatch: `The screenshot is ${current.width}×${current.height}; the baseline is ${baseline.width}×${baseline.height}`,
    };
  }
  const tolerance = Math.min(1, Math.max(0, opts.colorTolerance ?? 0.1));
  const max = MAX_YIQ_DELTA * tolerance * tolerance;
  const out = new Uint8Array(total * 4);
  let changed = 0;
  let aa = 0;
  for (let y = 0; y < current.height; y++) {
    for (let x = 0; x < current.width; x++) {
      const i = (y * current.width + x) * 4;
      const delta = yiqDelta(baseline.data, i, current.data, i);
      if (delta > max) {
        if (antialiased(baseline, current, x, y) || antialiased(current, baseline, x, y)) {
          aa++;
          out[i] = 250;
          out[i + 1] = 204;
          out[i + 2] = 21;
          out[i + 3] = 255;
        } else {
          changed++;
          out[i] = 244;
          out[i + 1] = 63;
          out[i + 2] = 94;
          out[i + 3] = 255;
        }
        continue;
      }
      const a = current.data[i + 3]!;
      const lum = 0.299 * blend(current.data[i]!, a) + 0.587 * blend(current.data[i + 1]!, a) + 0.114 * blend(current.data[i + 2]!, a);
      const v = Math.round(255 - (255 - lum) * 0.18);
      out[i] = out[i + 1] = out[i + 2] = v;
      out[i + 3] = 255;
    }
  }
  return { ratio: total ? changed / total : 0, changed, total, antialiased: aa, diff: { width: current.width, height: current.height, data: out } };
}

export interface VisualCheck {
  passed: boolean;
  ratio: number;
  /** Base64 PNG of the difference, when there is one worth showing. */
  diffPng?: string;
  message: string;
}

/** Compares two base64 PNGs against a threshold (share of pixels allowed to change). */
export function checkVisual(baselinePng: string, currentPng: string, threshold: number): VisualCheck {
  const comparison = compareImages(decodePng(Buffer.from(baselinePng, 'base64')), decodePng(Buffer.from(currentPng, 'base64')));
  const pct = (n: number) => `${(n * 100).toFixed(2)}%`;
  if (comparison.mismatch) return { passed: false, ratio: 1, message: `${comparison.mismatch}: accept the new screenshot as the baseline if the change is expected` };
  const passed = comparison.ratio <= threshold;
  return {
    passed,
    ratio: comparison.ratio,
    ...(comparison.changed || comparison.antialiased ? { diffPng: encodePng(comparison.diff!).toString('base64') } : {}),
    message: passed
      ? `${pct(comparison.ratio)} of the pixels changed (${pct(threshold)} allowed)`
      : `${pct(comparison.ratio)} of the pixels changed; at most ${pct(threshold)} may change`,
  };
}
