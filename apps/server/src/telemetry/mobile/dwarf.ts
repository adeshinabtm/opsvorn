// DWARF `.debug_line` decoding (versions 2 to 5) for native symbol files: maps machine addresses
// to source files and line numbers. Only rows where the location changes are kept.

export class DwarfError extends Error {}

export interface LineTable {
  files: string[];
  /** Ascending addresses; `line` 0 marks the end of a sequence (no source location). */
  addr: number[];
  file: number[];
  line: number[];
}

export const MAX_LINE_ROWS = 1_500_000;

class Reader {
  pos: number;
  constructor(
    readonly buf: Buffer,
    readonly le: boolean,
    pos = 0,
  ) {
    this.pos = pos;
  }
  u8(): number {
    if (this.pos >= this.buf.length) throw new DwarfError('Unexpected end of .debug_line');
    return this.buf[this.pos++]!;
  }
  i8(): number {
    const v = this.u8();
    return v > 127 ? v - 256 : v;
  }
  u16(): number {
    const v = this.le ? this.buf.readUInt16LE(this.pos) : this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  u32(): number {
    const v = this.le ? this.buf.readUInt32LE(this.pos) : this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  u64(): number {
    const v = this.le ? this.buf.readBigUInt64LE(this.pos) : this.buf.readBigUInt64BE(this.pos);
    this.pos += 8;
    return Number(v);
  }
  addr(size: number): number {
    if (size === 8) return this.u64();
    if (size === 4) return this.u32();
    if (size === 2) return this.u16();
    if (size === 1) return this.u8();
    throw new DwarfError(`Unsupported address size ${size}`);
  }
  uleb(): number {
    let result = 0;
    let mul = 1;
    for (;;) {
      const b = this.u8();
      result += (b & 0x7f) * mul;
      if (!(b & 0x80)) return result;
      mul *= 128;
      if (mul > 2 ** 63) throw new DwarfError('LEB128 value too large');
    }
  }
  sleb(): number {
    let result = 0;
    let mul = 1;
    let b: number;
    do {
      b = this.u8();
      result += (b & 0x7f) * mul;
      mul *= 128;
      if (mul > 2 ** 63) throw new DwarfError('LEB128 value too large');
    } while (b & 0x80);
    if (b & 0x40) result -= mul;
    return result;
  }
  cstr(): string {
    const end = this.buf.indexOf(0, this.pos);
    if (end < 0) throw new DwarfError('Unterminated string in .debug_line');
    const s = this.buf.toString('utf8', this.pos, end);
    this.pos = end + 1;
    return s;
  }
}

export interface DebugLineSections {
  debugLine: Buffer;
  /** `.debug_line_str` (DWARF 5). */
  lineStr?: Buffer | null;
  /** `.debug_str` (DWARF 5 DW_FORM_strp). */
  str?: Buffer | null;
  littleEndian?: boolean;
  /** Default address size when the unit header does not declare one (DWARF < 5). */
  addressSize?: number;
}

const DW_LNCT_path = 1;
const DW_LNCT_directory_index = 2;

function strAt(sec: Buffer | null | undefined, off: number): string {
  if (!sec || off >= sec.length) return '';
  const end = sec.indexOf(0, off);
  return sec.toString('utf8', off, end < 0 ? sec.length : end);
}

function readForm(r: Reader, form: number, offsetSize: number, s: DebugLineSections): string | number | null {
  switch (form) {
    case 0x08: // DW_FORM_string
      return r.cstr();
    case 0x1f: // DW_FORM_line_strp
      return strAt(s.lineStr, offsetSize === 8 ? r.u64() : r.u32());
    case 0x0e: // DW_FORM_strp
      return strAt(s.str, offsetSize === 8 ? r.u64() : r.u32());
    case 0x0f: // DW_FORM_udata
      return r.uleb();
    case 0x0b: // DW_FORM_data1
      return r.u8();
    case 0x05: // DW_FORM_data2
      return r.u16();
    case 0x06: // DW_FORM_data4
      return r.u32();
    case 0x07: // DW_FORM_data8
      r.pos += 8;
      return null;
    case 0x1e: // DW_FORM_data16 (MD5)
      r.pos += 16;
      return null;
    case 0x09: {
      // DW_FORM_block
      const n = r.uleb();
      r.pos += n;
      return null;
    }
    default:
      throw new DwarfError(`Unsupported form 0x${form.toString(16)} in .debug_line header`);
  }
}

function joinPath(dir: string, name: string): string {
  if (!dir || name.startsWith('/') || /^[A-Za-z]:[\\/]/.test(name)) return name;
  return `${dir.replace(/\/+$/, '')}/${name}`;
}

/** Decodes every line program of a `.debug_line` section. */
export function parseDebugLine(s: DebugLineSections): LineTable {
  const le = s.littleEndian ?? true;
  const buf = s.debugLine;
  const fileIndex = new Map<string, number>();
  const table: LineTable = { files: [], addr: [], file: [], line: [] };
  const rows: Array<[number, number, number]> = [];
  const fileId = (path: string) => {
    let id = fileIndex.get(path);
    if (id === undefined) {
      id = table.files.length;
      table.files.push(path);
      fileIndex.set(path, id);
    }
    return id;
  };
  let off = 0;
  while (off + 4 <= buf.length && rows.length < MAX_LINE_ROWS) {
    const r = new Reader(buf, le, off);
    let unitLength = r.u32();
    let offsetSize = 4;
    if (unitLength === 0xffffffff) {
      unitLength = r.u64();
      offsetSize = 8;
    }
    const unitEnd = r.pos + unitLength;
    if (unitLength === 0 || unitEnd > buf.length) break;
    off = unitEnd;
    try {
      decodeUnit(r, unitEnd, offsetSize, s, fileId, rows);
    } catch (err) {
      if (!(err instanceof DwarfError) && !(err instanceof RangeError)) throw err;
      // a malformed unit: skip it
    }
  }
  rows.sort((a, b) => a[0] - b[0] || (a[2] === 0 ? -1 : 0) - (b[2] === 0 ? -1 : 0));
  let last: [number, number, number] | null = null;
  for (const row of rows) {
    if (last && last[1] === row[1] && last[2] === row[2]) continue;
    if (last && last[0] === row[0]) {
      // same address: the later row wins
      table.file[table.file.length - 1] = row[1];
      table.line[table.line.length - 1] = row[2];
      last = row;
      continue;
    }
    table.addr.push(row[0]);
    table.file.push(row[1]);
    table.line.push(row[2]);
    last = row;
  }
  return table;
}

function decodeUnit(
  r: Reader,
  unitEnd: number,
  offsetSize: number,
  s: DebugLineSections,
  fileId: (path: string) => number,
  rows: Array<[number, number, number]>,
): void {
  const version = r.u16();
  if (version < 2 || version > 5) throw new DwarfError(`Unsupported .debug_line version ${version}`);
  let addressSize = s.addressSize ?? 8;
  if (version >= 5) {
    addressSize = r.u8();
    r.u8(); // segment selector size
  }
  const headerLength = offsetSize === 8 ? r.u64() : r.u32();
  const programStart = r.pos + headerLength;
  const minInst = r.u8();
  if (version >= 4) r.u8(); // maximum operations per instruction (VLIW only)
  const defaultIsStmt = r.u8() !== 0;
  const lineBase = r.i8();
  const lineRange = r.u8();
  const opcodeBase = r.u8();
  if (!lineRange) throw new DwarfError('line_range is 0');
  const stdLengths: number[] = [];
  for (let i = 1; i < opcodeBase; i++) stdLengths.push(r.u8());

  const dirs: string[] = [];
  const files: Array<{ name: string; dir: number }> = [];
  if (version >= 5) {
    const readEntries = (): Array<Record<number, string | number | null>> => {
      const formatCount = r.u8();
      const formats: Array<[number, number]> = [];
      for (let i = 0; i < formatCount; i++) formats.push([r.uleb(), r.uleb()]);
      const count = r.uleb();
      const out: Array<Record<number, string | number | null>> = [];
      for (let i = 0; i < count; i++) {
        const entry: Record<number, string | number | null> = {};
        for (const [type, form] of formats) entry[type] = readForm(r, form, offsetSize, s);
        out.push(entry);
      }
      return out;
    };
    for (const d of readEntries()) dirs.push(String(d[DW_LNCT_path] ?? ''));
    for (const f of readEntries()) files.push({ name: String(f[DW_LNCT_path] ?? ''), dir: Number(f[DW_LNCT_directory_index] ?? 0) });
  } else {
    dirs.push(''); // index 0: the compilation directory (in .debug_info)
    for (;;) {
      const d = r.cstr();
      if (!d) break;
      dirs.push(d);
    }
    files.push({ name: '', dir: 0 }); // file numbers are 1-based before DWARF 5
    for (;;) {
      const name = r.cstr();
      if (!name) break;
      const dir = r.uleb();
      r.uleb();
      r.uleb();
      files.push({ name, dir });
    }
  }
  const resolved = new Map<number, number>();
  const fileOf = (idx: number): number => {
    let id = resolved.get(idx);
    if (id === undefined) {
      const f = files[idx];
      id = fileId(f ? joinPath(dirs[f.dir] ?? '', f.name) : `file#${idx}`);
      resolved.set(idx, id);
    }
    return id;
  };

  r.pos = programStart;
  let address = 0;
  let file = 1;
  let line = 1;
  let isStmt = defaultIsStmt;
  const reset = () => {
    address = 0;
    file = 1;
    line = 1;
    isStmt = defaultIsStmt;
  };
  const emit = () => {
    if (isStmt && rows.length < MAX_LINE_ROWS) rows.push([address, fileOf(file), Math.max(1, line)]);
  };
  while (r.pos < unitEnd) {
    const op = r.u8();
    if (op >= opcodeBase) {
      const adjusted = op - opcodeBase;
      address += minInst * Math.floor(adjusted / lineRange);
      line += lineBase + (adjusted % lineRange);
      emit();
      continue;
    }
    switch (op) {
      case 0: {
        const len = r.uleb();
        const end = r.pos + len;
        const sub = len ? r.u8() : 0;
        if (sub === 1) {
          if (rows.length < MAX_LINE_ROWS) rows.push([address, 0, 0]);
          reset();
        } else if (sub === 2) address = r.addr(len - 1 || addressSize);
        else if (sub === 3) {
          const name = r.cstr();
          const dir = r.uleb();
          r.uleb();
          r.uleb();
          files.push({ name, dir });
        }
        r.pos = end;
        break;
      }
      case 1: // DW_LNS_copy
        emit();
        break;
      case 2: // DW_LNS_advance_pc
        address += minInst * r.uleb();
        break;
      case 3: // DW_LNS_advance_line
        line += r.sleb();
        break;
      case 4: // DW_LNS_set_file
        file = r.uleb();
        break;
      case 5: // DW_LNS_set_column
        r.uleb();
        break;
      case 6: // DW_LNS_negate_stmt
        isStmt = !isStmt;
        break;
      case 7: // DW_LNS_set_basic_block
      case 10: // DW_LNS_set_prologue_end
      case 11: // DW_LNS_set_epilogue_begin
        break;
      case 8: // DW_LNS_const_add_pc
        address += minInst * Math.floor((255 - opcodeBase) / lineRange);
        break;
      case 9: // DW_LNS_fixed_advance_pc
        address += r.u16();
        break;
      case 12: // DW_LNS_set_isa
        r.uleb();
        break;
      default:
        for (let i = 0; i < (stdLengths[op - 1] ?? 0); i++) r.uleb();
    }
  }
}

/** The source location of an address (binary search over the line table). */
export function lookupLine(table: LineTable | null | undefined, address: number): { file: string; line: number } | null {
  if (!table || !table.addr.length) return null;
  let lo = 0;
  let hi = table.addr.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (table.addr[mid]! <= address) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0 || table.line[found] === 0) return null;
  return { file: table.files[table.file[found]!] ?? '', line: table.line[found]! };
}

/** Assembles a DWARF 4 `.debug_line` unit from rows (fixtures and tests). */
export function buildDebugLine(files: string[], rows: Array<{ addr: number; file: number; line: number }>, endAddr: number): Buffer {
  const enc = (n: number) => {
    const out: number[] = [];
    do {
      let b = n & 0x7f;
      n = Math.floor(n / 128);
      if (n) b |= 0x80;
      out.push(b);
    } while (n);
    return out;
  };
  const senc = (n: number) => {
    const out: number[] = [];
    for (;;) {
      const b = n & 0x7f;
      n = Math.floor(n / 128);
      if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) {
        out.push(b);
        return out;
      }
      out.push(b | 0x80);
    }
  };
  const header: number[] = [1, 1, 1, -5 & 0xff, 14, 13, 0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1];
  header.push(0); // no include directories
  for (const f of files) header.push(...Buffer.from(f), 0, 0, 0, 0);
  header.push(0);
  const program: number[] = [];
  let line = 1;
  let file = 1;
  const setAddr = (a: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(a));
    program.push(0, 9, 2, ...b);
  };
  for (const row of rows) {
    setAddr(row.addr);
    if (row.file + 1 !== file) {
      file = row.file + 1;
      program.push(4, ...enc(file));
    }
    program.push(3, ...senc(row.line - line));
    line = row.line;
    program.push(1);
  }
  setAddr(endAddr);
  program.push(0, 1, 1);
  const body = Buffer.from([...header, ...program]);
  const unit = Buffer.alloc(4 + 2 + 4);
  unit.writeUInt32LE(2 + 4 + body.length, 0);
  unit.writeUInt16LE(4, 4);
  unit.writeUInt32LE(header.length, 6);
  return Buffer.concat([unit, body]);
}
