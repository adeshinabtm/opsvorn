/** A chart or status color used for text or a small icon: unchanged on dark surfaces, darkened until it is readable on light ones. */
export const inkColor = (color: string) => `color-mix(in oklab, ${color} var(--ink-share), var(--color-zinc-50))`;

/** A chart color used for a thin line: unchanged on dark surfaces, a shade deeper on light ones so yellow, lime and cyan lines stay visible. */
export const lineColor = (color: string) => `color-mix(in oklab, ${color} var(--line-share), var(--color-zinc-50))`;

/** The text color for a solid #rrggbb background: white, or near-black where white would be hard to read. */
export function textOn(background: string): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(background)?.[1];
  if (!hex) return '#ffffff';
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05) >= 3 ? '#ffffff' : '#17161c';
}

/** What the browser paints for any CSS color, as plain rgb() that other drawing tools understand. */
export function toRgb(color: string): string {
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!c) return color;
  c.fillStyle = color;
  c.fillRect(0, 0, 1, 1);
  const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}
