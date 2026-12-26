// What a device shows: the texts in a page source, and screenshots small enough to keep.
import { decodePng, encodePng, type RgbaImage } from '../visual';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const unescapeXml = (text: string) =>
  text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

const TEXT_ATTRIBUTE = /\s(text|content-desc|label|value|name|hint|placeholderValue)="([^"]*)"/g;

/** The texts of a page source (Android's `text` and `content-desc`, iOS's `label`, `value` and `name`), each once. */
export function screenTexts(source: string): string[] {
  const seen = new Set<string>();
  for (const [tag] of source.matchAll(/<[A-Za-z][^>]*>/g)) {
    if (/\svisible="false"/.test(tag) || /\sdisplayed="false"/.test(tag)) continue;
    for (const m of tag.matchAll(TEXT_ATTRIBUTE)) {
      const text = unescapeXml(m[2]!).trim();
      if (text) seen.add(text);
    }
  }
  return [...seen];
}

const KEEP_BELOW_BYTES = 200 * 1024;
const TARGET_WIDTH = 540;

/** Averages blocks of pixels, so a screenshot in a phone's full resolution shrinks to `width`. */
export function shrinkImage(img: RgbaImage, width: number): RgbaImage {
  const height = Math.max(1, Math.round((img.height * width) / img.width));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * img.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * img.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / width));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let i = (sy * img.width + x0) * 4, end = (sy * img.width + x1) * 4; i < end; i += 4) {
          r += img.data[i]!;
          g += img.data[i + 1]!;
          b += img.data[i + 2]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const at = (y * width + x) * 4;
      data[at] = r / n;
      data[at + 1] = g / n;
      data[at + 2] = b / n;
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/** A device's screenshot as it is kept: PNGs in full resolution shrink to 540 pixels on the short side. */
export function keepableScreenshot(base64: string): string {
  const clean = base64.replace(/\s+/g, '');
  const bytes = Buffer.from(clean, 'base64');
  if (bytes.length <= KEEP_BELOW_BYTES || imageExt(clean) !== 'png') return clean;
  try {
    const img = decodePng(bytes);
    const landscape = img.width > img.height;
    const width = landscape ? Math.round((img.width * TARGET_WIDTH) / img.height) : TARGET_WIDTH;
    return width < img.width ? encodePng(shrinkImage(img, width)).toString('base64') : clean;
  } catch {
    return clean;
  }
}

export const imageExt = (base64: string): 'jpg' | 'png' => (base64.startsWith('iVBOR') ? 'png' : 'jpg');
