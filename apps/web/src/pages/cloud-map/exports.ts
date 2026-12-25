import { toRgb } from '../../lib/colors';
import type { Bounds } from './MapCanvas';

const PAD = 32;
const PAINT = ['fill', 'stroke', 'color'] as const;

export function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const fileStamp = (d = new Date()) => d.toISOString().slice(0, 16).replace(/[:T]/g, '-');

/** Theme colors only exist inside the app, so the exported copy carries the colors that are on screen. */
function inlineThemeColors(svg: SVGSVGElement, clone: SVGSVGElement) {
  const theme = getComputedStyle(svg);
  const copies = clone.querySelectorAll('*');
  svg.querySelectorAll('*').forEach((el, i) => {
    const copy = copies[i]!;
    if (el.localName === 'style') copy.textContent = (el.textContent ?? '').replace(/var\((--[\w-]+)\)/g, (_, name: string) => toRgb(theme.getPropertyValue(name)));
    const painted = PAINT.filter((attr) => el.getAttribute(attr)?.includes('var('));
    if (!painted.length) return;
    const style = getComputedStyle(el);
    for (const attr of painted) copy.setAttribute(attr, toRgb(style.getPropertyValue(attr)));
  });
  return { background: toRgb(theme.getPropertyValue('--color-zinc-950')), text: toRgb(theme.getPropertyValue('--color-zinc-200')) };
}

/** The whole map (not just the visible part) as a standalone SVG document. */
export function mapSvg(svg: SVGSVGElement, b: Bounds, title: string): { text: string; width: number; height: number } {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const colors = inlineThemeColors(svg, clone);
  for (const el of Array.from(clone.querySelectorAll('[data-noexport]'))) el.remove();
  const root = clone.querySelector('[data-viewport]');
  root?.setAttribute('transform', `translate(${PAD - b.x} ${PAD + 24 - b.y})`);
  const width = Math.ceil(b.w + 2 * PAD);
  const height = Math.ceil(b.h + 2 * PAD + 24);
  for (const attr of ['class', 'tabindex', 'role', 'aria-label', 'data-bounds']) clone.removeAttribute(attr);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const ns = 'http://www.w3.org/2000/svg';
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', '100%');
  bg.setAttribute('height', '100%');
  bg.setAttribute('fill', colors.background);
  clone.insertBefore(bg, clone.firstChild);
  const heading = document.createElementNS(ns, 'text');
  heading.setAttribute('x', String(PAD));
  heading.setAttribute('y', String(PAD));
  heading.setAttribute('font-size', '14');
  heading.setAttribute('font-weight', '600');
  heading.setAttribute('fill', colors.text);
  heading.textContent = title;
  clone.insertBefore(heading, bg.nextSibling);
  return { text: `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`, width, height };
}

export function downloadSvg(svg: SVGSVGElement, b: Bounds, title: string) {
  const { text } = mapSvg(svg, b, title);
  downloadBlob(`opsvorn-cloud-map-${fileStamp()}.svg`, new Blob([text], { type: 'image/svg+xml' }));
}

/** A PNG of the whole map (2x, capped at 8192 px on the long side). */
export async function downloadPng(svg: SVGSVGElement, b: Bounds, title: string) {
  const { text, width, height } = mapSvg(svg, b, title);
  const scale = Math.min(2, 8192 / Math.max(width, height));
  const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('The map could not be drawn as an image'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const c = canvas.getContext('2d');
    if (!c) throw new Error('Canvas is not available in this browser');
    c.scale(scale, scale);
    c.drawImage(img, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('The PNG could not be created');
    downloadBlob(`opsvorn-cloud-map-${fileStamp()}.png`, blob);
  } finally {
    URL.revokeObjectURL(url);
  }
}
