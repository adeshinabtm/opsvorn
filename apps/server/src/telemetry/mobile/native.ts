// Native symbol tables extracted from Mach-O (dSYM) and ELF files, and address lookups.
import type { LineTable } from './dwarf';
import { lookupLine } from './dwarf';

export interface NativeSymbols {
  format: 'macho' | 'elf';
  /** Mach-O LC_UUID or ELF GNU build id: lowercase hex without dashes. */
  debugId: string | null;
  arch: string;
  /** Image or library name (`AcmeShop`, `libacme.so`). */
  name: string | null;
  /** Unslid start of the __TEXT segment (Mach-O) or first PT_LOAD (ELF); frame offsets are relative to it. */
  textVmaddr: number;
  /** Sorted by address. A size of 0 means "up to the next symbol". */
  symbols: { addr: number[]; size: number[]; name: string[] };
  lines: LineTable | null;
}

export interface NativeLocation {
  function: string | null;
  symbolOffset: number | null;
  file: string | null;
  line: number | null;
}

export const MAX_SYMBOLS = 2_000_000;

/** Sorts symbols by address and drops duplicates (one name per address, the first wins). */
export function finalizeSymbols(list: Array<{ addr: number; size: number; name: string }>): NativeSymbols['symbols'] {
  list.sort((a, b) => a.addr - b.addr || b.size - a.size);
  const out: NativeSymbols['symbols'] = { addr: [], size: [], name: [] };
  for (const s of list) {
    if (out.addr.length && out.addr[out.addr.length - 1] === s.addr) continue;
    if (out.addr.length >= MAX_SYMBOLS) break;
    out.addr.push(s.addr);
    out.size.push(s.size);
    out.name.push(s.name);
  }
  return out;
}

/** Resolves an unslid address to its function and (with line tables) source location. */
export function lookupAddress(info: NativeSymbols, vmaddr: number): NativeLocation | null {
  const { addr, size, name } = info.symbols;
  let fn: string | null = null;
  let symbolOffset: number | null = null;
  let lo = 0;
  let hi = addr.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (addr[mid]! <= vmaddr) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found >= 0) {
    const sz = size[found]!;
    const next = found + 1 < addr.length ? addr[found + 1]! : Infinity;
    const end = sz > 0 ? addr[found]! + sz : next;
    if (vmaddr < end && vmaddr - addr[found]! < 16 * 1024 * 1024) {
      fn = name[found]!;
      symbolOffset = vmaddr - addr[found]!;
    }
  }
  const loc = lookupLine(info.lines, vmaddr);
  if (!fn && !loc) return null;
  return { function: fn, symbolOffset, file: loc?.file ?? null, line: loc?.line ?? null };
}

/** Normalizes a Mach-O UUID or build id: lowercase hex without dashes. */
export function normalizeDebugId(id: string | null | undefined): string | null {
  if (!id) return null;
  const v = String(id).toLowerCase().replace(/[^0-9a-f]/g, '');
  return v.length >= 8 ? v.slice(0, 64) : null;
}

const ARCH_ALIASES: Record<string, string> = {
  'arm64-v8a': 'arm64',
  aarch64: 'arm64',
  armeabi: 'armeabi-v7a',
  armv7l: 'armeabi-v7a',
  armv8l: 'armeabi-v7a',
  arm: 'armeabi-v7a',
  amd64: 'x86_64',
  x64: 'x86_64',
  i386: 'x86',
  i686: 'x86',
  ia32: 'x86',
};

/** One name per architecture: Android ABIs, `os.arch` values and Apple slices (`arm64-v8a`, `aarch64` -> `arm64`). */
export function normalizeArch(arch: string | null | undefined): string | null {
  const a = String(arch ?? '')
    .trim()
    .toLowerCase();
  if (!a) return null;
  return ARCH_ALIASES[a] ?? a.slice(0, 32);
}

/** Leading-underscore C symbols (`_main` -> `main`), as shown by Apple's tools. */
export function cleanMachoName(name: string): string {
  return name.startsWith('_') ? name.slice(1) : name;
}
