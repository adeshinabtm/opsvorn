// Mach-O (thin and universal) parsing for dSYM companion files: LC_UUID, architecture, the
// __TEXT base address, the nlist symbol table and the __DWARF,__debug_line line table.
import { parseDebugLine } from './dwarf';
import { cleanMachoName, finalizeSymbols, type NativeSymbols } from './native';

export class MachOError extends Error {}

const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const MH_MAGIC = 0xfeedface;
const MH_MAGIC_64 = 0xfeedfacf;
const LC_SEGMENT = 0x1;
const LC_SYMTAB = 0x2;
const LC_SEGMENT_64 = 0x19;
const LC_UUID = 0x1b;

export const CPU_ARM64 = 0x0100000c;
export const CPU_X86_64 = 0x01000007;

export function archName(cputype: number, subtype: number): string {
  const sub = subtype & 0xffffff;
  switch (cputype >>> 0) {
    case CPU_ARM64:
      return sub === 2 ? 'arm64e' : 'arm64';
    case 0x0200000c:
      return 'arm64_32';
    case CPU_X86_64:
      return sub === 8 ? 'x86_64h' : 'x86_64';
    case 12:
      return sub === 11 ? 'armv7s' : sub === 12 ? 'armv7k' : 'armv7';
    case 7:
      return 'i386';
    default:
      return `cpu_${(cputype >>> 0).toString(16)}`;
  }
}

/** True for thin or universal Mach-O files (Java class files share the universal magic; the arch count tells them apart). */
export function isMachO(buf: Uint8Array): boolean {
  if (buf.length < 8) return false;
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const le = b.readUInt32LE(0);
  if (le === MH_MAGIC_64 || le === MH_MAGIC) return true;
  const be = b.readUInt32BE(0);
  return (be === FAT_MAGIC || be === FAT_MAGIC_64) && b.readUInt32BE(4) > 0 && b.readUInt32BE(4) < 32;
}

/** Parses every architecture slice of a Mach-O file. */
export function parseMachO(input: Uint8Array, opts: { name?: string | null } = {}): NativeSymbols[] {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 8) throw new MachOError('File too small for Mach-O');
  const be = buf.readUInt32BE(0);
  if (be === FAT_MAGIC || be === FAT_MAGIC_64) {
    const n = buf.readUInt32BE(4);
    if (!n || n > 32) throw new MachOError('Invalid universal binary header');
    const out: NativeSymbols[] = [];
    for (let i = 0; i < n; i++) {
      let offset: number;
      let size: number;
      if (be === FAT_MAGIC) {
        const p = 8 + i * 20;
        offset = buf.readUInt32BE(p + 8);
        size = buf.readUInt32BE(p + 12);
      } else {
        const p = 8 + i * 32;
        offset = Number(buf.readBigUInt64BE(p + 8));
        size = Number(buf.readBigUInt64BE(p + 16));
      }
      if (offset + size > buf.length) throw new MachOError('Truncated universal binary');
      out.push(parseThin(buf.subarray(offset, offset + size), opts.name ?? null));
    }
    return out;
  }
  return [parseThin(buf, opts.name ?? null)];
}

function cstr(buf: Buffer, start: number, max: number): string {
  const end = buf.indexOf(0, start);
  return buf.toString('latin1', start, end < 0 || end > start + max ? start + max : end);
}

function parseThin(buf: Buffer, name: string | null): NativeSymbols {
  const magic = buf.readUInt32LE(0);
  if (magic !== MH_MAGIC_64 && magic !== MH_MAGIC) {
    if (buf.readUInt32BE(0) === MH_MAGIC_64 || buf.readUInt32BE(0) === MH_MAGIC) throw new MachOError('Big-endian Mach-O files are not supported');
    throw new MachOError('Not a Mach-O file');
  }
  const is64 = magic === MH_MAGIC_64;
  const cputype = buf.readUInt32LE(4);
  const cpusubtype = buf.readUInt32LE(8);
  const ncmds = buf.readUInt32LE(16);
  let p = is64 ? 32 : 28;
  let uuid: string | null = null;
  let textVmaddr = 0;
  let symtab: { symoff: number; nsyms: number; stroff: number; strsize: number } | null = null;
  const dwarf: Record<string, Buffer> = {};
  for (let i = 0; i < ncmds; i++) {
    if (p + 8 > buf.length) throw new MachOError('Truncated load commands');
    const cmd = buf.readUInt32LE(p);
    const cmdsize = buf.readUInt32LE(p + 4);
    if (cmdsize < 8 || p + cmdsize > buf.length) throw new MachOError('Corrupt load command');
    if (cmd === LC_UUID) uuid = buf.toString('hex', p + 8, p + 24);
    else if (cmd === LC_SYMTAB) {
      symtab = { symoff: buf.readUInt32LE(p + 8), nsyms: buf.readUInt32LE(p + 12), stroff: buf.readUInt32LE(p + 16), strsize: buf.readUInt32LE(p + 20) };
    } else if (cmd === LC_SEGMENT_64 || cmd === LC_SEGMENT) {
      const seg = cstr(buf, p + 8, 16);
      const vmaddr = cmd === LC_SEGMENT_64 ? Number(buf.readBigUInt64LE(p + 24)) : buf.readUInt32LE(p + 24);
      if (seg === '__TEXT') textVmaddr = vmaddr;
      const nsects = buf.readUInt32LE(p + (cmd === LC_SEGMENT_64 ? 64 : 48));
      let s = p + (cmd === LC_SEGMENT_64 ? 72 : 56);
      for (let j = 0; j < nsects; j++) {
        const sect = cstr(buf, s, 16);
        const size = cmd === LC_SEGMENT_64 ? Number(buf.readBigUInt64LE(s + 40)) : buf.readUInt32LE(s + 36);
        const offset = buf.readUInt32LE(s + (cmd === LC_SEGMENT_64 ? 48 : 40));
        if (seg === '__DWARF' && /^__debug_(line|line_str|str)$/.test(sect) && offset && offset + size <= buf.length) {
          dwarf[sect] = buf.subarray(offset, offset + size);
        }
        s += cmd === LC_SEGMENT_64 ? 80 : 68;
      }
    }
    p += cmdsize;
  }
  const list: Array<{ addr: number; size: number; name: string }> = [];
  if (symtab) {
    const entry = is64 ? 16 : 12;
    if (symtab.symoff + symtab.nsyms * entry > buf.length || symtab.stroff + symtab.strsize > buf.length) throw new MachOError('Truncated symbol table');
    for (let i = 0; i < symtab.nsyms; i++) {
      const e = symtab.symoff + i * entry;
      const strx = buf.readUInt32LE(e);
      const type = buf[e + 4]!;
      const value = is64 ? Number(buf.readBigUInt64LE(e + 8)) : buf.readUInt32LE(e + 8);
      const isStab = (type & 0xe0) !== 0;
      const keep = isStab ? type === 0x24 /* N_FUN */ : (type & 0x0e) === 0x0e; /* N_SECT */
      if (!keep || !strx || strx >= symtab.strsize || !value) continue;
      const sym = cstr(buf, symtab.stroff + strx, Math.min(4096, symtab.strsize - strx));
      if (!sym || sym.startsWith('ltmp') || sym.startsWith('l_') || sym.startsWith('L')) continue;
      list.push({ addr: value, size: 0, name: cleanMachoName(sym) });
    }
  }
  let lines = null;
  if (dwarf.__debug_line) {
    lines = parseDebugLine({ debugLine: dwarf.__debug_line, lineStr: dwarf.__debug_line_str, str: dwarf.__debug_str, littleEndian: true, addressSize: is64 ? 8 : 4 });
  }
  return {
    format: 'macho',
    debugId: uuid,
    arch: archName(cputype, cpusubtype),
    name,
    textVmaddr,
    symbols: finalizeSymbols(list),
    lines: lines && lines.addr.length ? lines : null,
  };
}

/** Formats a raw UUID as Apple does (`8-4-4-4-12`, uppercase). */
export function formatUuid(hex: string): string {
  const h = hex.toUpperCase();
  return h.length === 32 ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : h;
}

export interface MachOSliceSpec {
  uuid: string;
  cputype?: number;
  cpusubtype?: number;
  textVmaddr?: number;
  symbols: Array<{ name: string; addr: number }>;
  /** Optional DWARF `.debug_line` contents for the __DWARF segment. */
  debugLine?: Buffer;
}

/** Builds a minimal 64-bit Mach-O dSYM companion file (fixtures, tests and the demo). */
export function buildMachO(spec: MachOSliceSpec): Buffer {
  const strings: Buffer[] = [Buffer.from([0x20, 0])];
  let strSize = 2;
  const nlist = Buffer.alloc(spec.symbols.length * 16);
  spec.symbols.forEach((s, i) => {
    const str = Buffer.from(`_${s.name}\0`, 'latin1');
    nlist.writeUInt32LE(strSize, i * 16);
    nlist[i * 16 + 4] = 0x0f; // N_SECT | N_EXT
    nlist[i * 16 + 5] = 1;
    nlist.writeBigUInt64LE(BigInt(s.addr), i * 16 + 8);
    strings.push(str);
    strSize += str.length;
  });
  const strtab = Buffer.concat(strings);
  const hasDwarf = !!spec.debugLine?.length;
  const textCmdSize = 72 + 80;
  const dwarfCmdSize = hasDwarf ? 72 + 80 : 0;
  const sizeofcmds = 24 + textCmdSize + dwarfCmdSize + 24;
  const headerEnd = 32 + sizeofcmds;
  const symoff = Math.ceil(headerEnd / 8) * 8;
  const stroff = symoff + nlist.length;
  const dwarfOff = stroff + strtab.length;
  const total = dwarfOff + (spec.debugLine?.length ?? 0);
  const out = Buffer.alloc(total);
  const textVmaddr = spec.textVmaddr ?? 0x100000000;
  out.writeUInt32LE(MH_MAGIC_64, 0);
  out.writeUInt32LE(spec.cputype ?? CPU_ARM64, 4);
  out.writeUInt32LE(spec.cpusubtype ?? 0, 8);
  out.writeUInt32LE(0xa, 12); // MH_DSYM
  out.writeUInt32LE(hasDwarf ? 4 : 3, 16);
  out.writeUInt32LE(sizeofcmds, 20);
  let p = 32;
  out.writeUInt32LE(LC_UUID, p);
  out.writeUInt32LE(24, p + 4);
  Buffer.from(spec.uuid.replace(/-/g, ''), 'hex').copy(out, p + 8);
  p += 24;
  const segment = (segname: string, vmaddr: number, vmsize: number, fileoff: number, filesize: number, sectname: string, sectAddr: number, sectSize: number, sectOffset: number) => {
    out.writeUInt32LE(LC_SEGMENT_64, p);
    out.writeUInt32LE(152, p + 4);
    out.write(segname, p + 8, 'latin1');
    out.writeBigUInt64LE(BigInt(vmaddr), p + 24);
    out.writeBigUInt64LE(BigInt(vmsize), p + 32);
    out.writeBigUInt64LE(BigInt(fileoff), p + 40);
    out.writeBigUInt64LE(BigInt(filesize), p + 48);
    out.writeUInt32LE(1, p + 64);
    const s = p + 72;
    out.write(sectname, s, 'latin1');
    out.write(segname, s + 16, 'latin1');
    out.writeBigUInt64LE(BigInt(sectAddr), s + 32);
    out.writeBigUInt64LE(BigInt(sectSize), s + 40);
    out.writeUInt32LE(sectOffset, s + 48);
    p += 152;
  };
  segment('__TEXT', textVmaddr, 0x100000, 0, 0, '__text', textVmaddr + 0x4000, 0xf0000, 0);
  if (hasDwarf) segment('__DWARF', textVmaddr + 0x200000, spec.debugLine!.length, dwarfOff, spec.debugLine!.length, '__debug_line', textVmaddr + 0x200000, spec.debugLine!.length, dwarfOff);
  out.writeUInt32LE(LC_SYMTAB, p);
  out.writeUInt32LE(24, p + 4);
  out.writeUInt32LE(symoff, p + 8);
  out.writeUInt32LE(spec.symbols.length, p + 12);
  out.writeUInt32LE(stroff, p + 16);
  out.writeUInt32LE(strtab.length, p + 20);
  nlist.copy(out, symoff);
  strtab.copy(out, stroff);
  if (hasDwarf) spec.debugLine!.copy(out, dwarfOff);
  return out;
}

/** Wraps thin Mach-O slices into a universal binary. */
export function buildFatMachO(slices: Buffer[]): Buffer {
  const align = 1 << 14;
  const header = Buffer.alloc(8 + slices.length * 20);
  header.writeUInt32BE(FAT_MAGIC, 0);
  header.writeUInt32BE(slices.length, 4);
  const parts: Buffer[] = [header];
  let offset = Math.ceil(header.length / align) * align;
  parts.push(Buffer.alloc(offset - header.length));
  slices.forEach((slice, i) => {
    const p = 8 + i * 20;
    header.writeUInt32BE(slice.readUInt32LE(4), p);
    header.writeUInt32BE(slice.readUInt32LE(8), p + 4);
    header.writeUInt32BE(offset, p + 8);
    header.writeUInt32BE(slice.length, p + 12);
    header.writeUInt32BE(14, p + 16);
    parts.push(slice);
    const padded = Math.ceil(slice.length / align) * align;
    if (i < slices.length - 1) parts.push(Buffer.alloc(padded - slice.length));
    offset += padded;
  });
  return Buffer.concat(parts);
}
