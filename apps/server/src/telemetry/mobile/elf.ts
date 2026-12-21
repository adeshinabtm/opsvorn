// ELF parsing for Android NDK libraries and Flutter split debug info: GNU build id, machine,
// function symbols (.symtab, else .dynsym) and the DWARF .debug_line table (plain or compressed).
import { inflateSync } from 'node:zlib';
import { parseDebugLine } from './dwarf';
import { finalizeSymbols, type NativeSymbols } from './native';

export class ElfError extends Error {}

export function isElf(buf: Uint8Array): boolean {
  return buf.length >= 16 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
}

const MACHINES: Record<number, string> = { 183: 'arm64', 62: 'x86_64', 40: 'armeabi-v7a', 3: 'x86' };

interface Section {
  name: string;
  type: number;
  flags: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
  entsize: number;
}

export function parseElf(input: Uint8Array, opts: { name?: string | null } = {}): NativeSymbols {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!isElf(buf)) throw new ElfError('Not an ELF file');
  const is64 = buf[4] === 2;
  const le = buf[5] !== 2;
  const u16 = (o: number) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const u64 = (o: number) => Number(le ? buf.readBigUInt64LE(o) : buf.readBigUInt64BE(o));
  const word = (o: number) => (is64 ? u64(o) : u32(o));
  const machine = u16(18);
  const phoff = is64 ? u64(32) : u32(28);
  const shoff = is64 ? u64(40) : u32(32);
  const phentsize = u16(is64 ? 54 : 42);
  const phnum = u16(is64 ? 56 : 44);
  const shentsize = u16(is64 ? 58 : 46);
  const shnum = u16(is64 ? 60 : 48);
  const shstrndx = u16(is64 ? 62 : 50);
  if (!shoff || !shnum || shoff + shnum * shentsize > buf.length) throw new ElfError('ELF file has no section headers');

  const sections: Section[] = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    sections.push({
      name: '',
      type: u32(o + 4),
      flags: word(o + 8),
      addr: is64 ? u64(o + 16) : u32(o + 12),
      offset: is64 ? u64(o + 24) : u32(o + 16),
      size: is64 ? u64(o + 32) : u32(o + 20),
      link: u32(is64 ? o + 40 : o + 24),
      entsize: is64 ? u64(o + 56) : u32(o + 36),
    });
  }
  const shstr = sections[shstrndx];
  for (let i = 0; i < shnum; i++) {
    const nameOff = u32(shoff + i * shentsize);
    if (shstr && shstr.offset + nameOff < buf.length) {
      const start = shstr.offset + nameOff;
      const end = buf.indexOf(0, start);
      sections[i]!.name = buf.toString('latin1', start, end < 0 ? start : end);
    }
  }
  const data = (s: Section | undefined): Buffer | null => {
    if (!s || s.type === 8 /* NOBITS */ || s.offset + s.size > buf.length) return null;
    let raw = buf.subarray(s.offset, s.offset + s.size);
    try {
      if (s.flags & 0x800) {
        // SHF_COMPRESSED: Elf_Chdr then zlib data
        const type = u32(s.offset);
        if (type !== 1) return null;
        raw = inflateSync(raw.subarray(is64 ? 24 : 12));
      } else if (s.name.startsWith('.zdebug') && raw.toString('latin1', 0, 4) === 'ZLIB') {
        raw = inflateSync(raw.subarray(12));
      }
    } catch {
      return null;
    }
    return raw;
  };
  const byName = (...names: string[]) => sections.find((s) => names.includes(s.name));

  let buildId: string | null = null;
  for (const s of sections.filter((x) => x.type === 7 /* NOTE */)) {
    const note = data(s);
    if (!note) continue;
    let p = 0;
    while (p + 12 <= note.length) {
      const namesz = le ? note.readUInt32LE(p) : note.readUInt32BE(p);
      const descsz = le ? note.readUInt32LE(p + 4) : note.readUInt32BE(p + 4);
      const type = le ? note.readUInt32LE(p + 8) : note.readUInt32BE(p + 8);
      const nameStart = p + 12;
      const descStart = nameStart + Math.ceil(namesz / 4) * 4;
      if (type === 3 && note.toString('latin1', nameStart, nameStart + 3) === 'GNU' && descStart + descsz <= note.length) {
        buildId = note.toString('hex', descStart, descStart + descsz);
        break;
      }
      p = descStart + Math.ceil(descsz / 4) * 4;
    }
    if (buildId) break;
  }

  let textVmaddr = 0;
  if (phoff && phnum && phoff + phnum * phentsize <= buf.length) {
    for (let i = 0; i < phnum; i++) {
      const o = phoff + i * phentsize;
      if (u32(o) === 1 /* PT_LOAD */) {
        textVmaddr = is64 ? u64(o + 16) : u32(o + 8);
        break;
      }
    }
  }

  const list: Array<{ addr: number; size: number; name: string }> = [];
  const symtab = sections.find((s) => s.type === 2) ?? sections.find((s) => s.type === 11);
  const symData = data(symtab);
  const strData = symtab ? data(sections[symtab.link]) : null;
  if (symtab && symData && strData) {
    const entsize = symtab.entsize || (is64 ? 24 : 16);
    for (let p = 0; p + entsize <= symData.length; p += entsize) {
      const nameOff = le ? symData.readUInt32LE(p) : symData.readUInt32BE(p);
      const info = is64 ? symData[p + 4]! : symData[p + 12]!;
      const shndx = is64 ? (le ? symData.readUInt16LE(p + 6) : symData.readUInt16BE(p + 6)) : le ? symData.readUInt16LE(p + 14) : symData.readUInt16BE(p + 14);
      const value = is64 ? Number(le ? symData.readBigUInt64LE(p + 8) : symData.readBigUInt64BE(p + 8)) : le ? symData.readUInt32LE(p + 4) : symData.readUInt32BE(p + 4);
      const size = is64 ? Number(le ? symData.readBigUInt64LE(p + 16) : symData.readBigUInt64BE(p + 16)) : le ? symData.readUInt32LE(p + 8) : symData.readUInt32BE(p + 8);
      const type = info & 0xf;
      if (!nameOff || !shndx || !value) continue;
      // Functions, plus Dart's snapshot symbols (objects) in Flutter split debug info.
      if (type !== 2 && !(type === 1 && /^_kDart/.test(nameAt(strData, nameOff)))) continue;
      const name = nameAt(strData, nameOff);
      if (!name || name.startsWith('$')) continue;
      // ARM Thumb functions have the low bit set.
      list.push({ addr: machine === 40 ? value & ~1 : value, size, name });
    }
  }

  const debugLine = data(byName('.debug_line', '.zdebug_line'));
  let lines = null;
  if (debugLine) {
    lines = parseDebugLine({
      debugLine,
      lineStr: data(byName('.debug_line_str', '.zdebug_line_str')),
      str: data(byName('.debug_str', '.zdebug_str')),
      littleEndian: le,
      addressSize: is64 ? 8 : 4,
    });
  }
  return {
    format: 'elf',
    debugId: buildId,
    arch: MACHINES[machine] ?? `machine_${machine}`,
    name: opts.name ?? null,
    textVmaddr,
    symbols: finalizeSymbols(list),
    lines: lines && lines.addr.length ? lines : null,
  };
}

function nameAt(strtab: Buffer, off: number): string {
  if (off >= strtab.length) return '';
  const end = strtab.indexOf(0, off);
  return strtab.toString('utf8', off, end < 0 ? strtab.length : end);
}

/** Builds a minimal little-endian ELF64 shared object (fixtures and tests). */
export function buildElf(spec: { buildId: string; machine?: number; symbols: Array<{ name: string; addr: number; size: number }>; debugLine?: Buffer }): Buffer {
  const names = ['', '.text', '.note.gnu.build-id', '.symtab', '.strtab', '.shstrtab', ...(spec.debugLine ? ['.debug_line'] : [])];
  const shstrParts: Buffer[] = [];
  const shNameOff: number[] = [];
  let off = 0;
  for (const n of names) {
    shNameOff.push(off);
    const b = Buffer.from(`${n}\0`, 'latin1');
    shstrParts.push(b);
    off += b.length;
  }
  const shstrtab = Buffer.concat(shstrParts);
  const id = Buffer.from(spec.buildId, 'hex');
  const note = Buffer.alloc(12 + 4 + Math.ceil(id.length / 4) * 4);
  note.writeUInt32LE(4, 0);
  note.writeUInt32LE(id.length, 4);
  note.writeUInt32LE(3, 8);
  note.write('GNU\0', 12, 'latin1');
  id.copy(note, 16);
  const strParts: Buffer[] = [Buffer.from([0])];
  let strOff = 1;
  const symtab = Buffer.alloc(24 * (spec.symbols.length + 1));
  spec.symbols.forEach((s, i) => {
    const p = 24 * (i + 1);
    symtab.writeUInt32LE(strOff, p);
    symtab[p + 4] = 0x12; // STB_GLOBAL | STT_FUNC
    symtab.writeUInt16LE(1, p + 6);
    symtab.writeBigUInt64LE(BigInt(s.addr), p + 8);
    symtab.writeBigUInt64LE(BigInt(s.size), p + 16);
    const b = Buffer.from(`${s.name}\0`, 'utf8');
    strParts.push(b);
    strOff += b.length;
  });
  const strtab = Buffer.concat(strParts);
  const blobs = [Buffer.alloc(16), note, symtab, strtab, shstrtab, ...(spec.debugLine ? [spec.debugLine] : [])];
  const offsets: number[] = [];
  let pos = 64;
  for (const b of blobs) {
    pos = Math.ceil(pos / 8) * 8;
    offsets.push(pos);
    pos += b.length;
  }
  const shoff = Math.ceil(pos / 8) * 8;
  const out = Buffer.alloc(shoff + 64 * names.length);
  out.write('\x7fELF', 0, 'latin1');
  out[4] = 2;
  out[5] = 1;
  out[6] = 1;
  out.writeUInt16LE(3, 16); // ET_DYN
  out.writeUInt16LE(spec.machine ?? 183, 18);
  out.writeUInt32LE(1, 20);
  out.writeBigUInt64LE(BigInt(shoff), 40);
  out.writeUInt16LE(64, 52);
  out.writeUInt16LE(56, 54);
  out.writeUInt16LE(64, 58);
  out.writeUInt16LE(names.length, 60);
  out.writeUInt16LE(5, 62);
  blobs.forEach((b, i) => b.copy(out, offsets[i]!));
  const types = [1, 7, 2, 3, 3, 1];
  for (let i = 1; i < names.length; i++) {
    const o = shoff + i * 64;
    out.writeUInt32LE(shNameOff[i]!, o);
    out.writeUInt32LE(types[i - 1] ?? 1, o + 4);
    out.writeBigUInt64LE(BigInt(i === 1 ? 6 : 0), o + 8);
    out.writeBigUInt64LE(BigInt(i === 1 ? 0x1000 : 0), o + 16);
    out.writeBigUInt64LE(BigInt(offsets[i - 1]!), o + 24);
    out.writeBigUInt64LE(BigInt(blobs[i - 1]!.length), o + 32);
    if (i === 3) {
      out.writeUInt32LE(4, o + 40); // .symtab links to .strtab
      out.writeBigUInt64LE(24n, o + 56);
    }
  }
  return out;
}
