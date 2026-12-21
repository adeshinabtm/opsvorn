// Android R8 / ProGuard `mapping.txt` parsing and Java stack trace deobfuscation: class names,
// method names, line ranges and inlined frames (an inlined call expands into several frames).

export interface R8Member {
  obfStart: number | null;
  obfEnd: number | null;
  returnType: string;
  /** Original method name, qualified with its class when it was inlined from another class. */
  original: string;
  args: string;
  origStart: number | null;
  origEnd: number | null;
  obfuscated: string;
}

interface R8Class {
  original: string;
  obfuscated: string;
  sourceFile: string | null;
  members: Map<string, R8Member[]>;
}

export interface DeobfuscatedFrame {
  className: string;
  method: string;
  file: string | null;
  line: number | null;
  /** The frame was expanded from an inlined call. */
  inlined: boolean;
}

const CLASS_RE = /^(\S+)\s+->\s+(\S+?):\s*$/;
const METHOD_RE = /^\s+(?:(\d+):(\d+):)?(\S+)\s+([^\s(]+)\(([^)]*)\)(?::(\d+)(?::(\d+))?)?\s+->\s+(\S+)\s*$/;
const SOURCE_FILE_RE = /^\s*#\s*(\{.*"id"\s*:\s*"sourceFile".*\})\s*$/;

/** A parsed mapping file. Classes are indexed on load; their members are parsed on first use. */
export class R8Mapping {
  private readonly text: string;
  /** Obfuscated class name -> [start, end) offsets of its block in the text. */
  private readonly blocks = new Map<string, { original: string; start: number; end: number }>();
  private readonly byOriginal = new Map<string, string>();
  private readonly parsed = new Map<string, R8Class>();
  readonly mapId: string | null;

  constructor(text: string) {
    this.text = text;
    let mapId: string | null = null;
    let pos = 0;
    let current: { obf: string; original: string; start: number } | null = null;
    while (pos < text.length) {
      let nl = text.indexOf('\n', pos);
      if (nl < 0) nl = text.length;
      const c = text.charCodeAt(pos);
      if (c === 35 /* # */) {
        if (!current) {
          const m = /^#\s*pg_map_id:\s*(\S+)/.exec(text.slice(pos, Math.min(nl, pos + 200)));
          if (m) mapId = m[1]!;
        }
      } else if (c !== 32 && c !== 9 && nl > pos) {
        const m = CLASS_RE.exec(text.slice(pos, nl).replace(/\r$/, ''));
        if (m) {
          if (current) this.blocks.set(current.obf, { original: current.original, start: current.start, end: pos });
          current = { obf: m[2]!, original: m[1]!, start: nl + 1 };
          this.byOriginal.set(m[1]!, m[2]!);
        }
      }
      pos = nl + 1;
    }
    if (current) this.blocks.set(current.obf, { original: current.original, start: current.start, end: text.length });
    this.mapId = mapId;
  }

  get classCount(): number {
    return this.blocks.size;
  }

  /** The original name of an obfuscated class (or null when the class is not in the mapping). */
  originalClass(obfuscated: string): string | null {
    return this.blocks.get(obfuscated)?.original ?? null;
  }

  private classOf(obfuscated: string): R8Class | null {
    const hit = this.parsed.get(obfuscated);
    if (hit) return hit;
    const block = this.blocks.get(obfuscated);
    if (!block) return null;
    const cls: R8Class = { original: block.original, obfuscated, sourceFile: null, members: new Map() };
    const body = this.text.slice(block.start, block.end);
    let first = true;
    for (const rawLine of body.split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (!line.trim()) continue;
      if (/^\s*#/.test(line)) {
        if (first) {
          const m = SOURCE_FILE_RE.exec(line);
          if (m) {
            try {
              const meta = JSON.parse(m[1]!) as { fileName?: unknown };
              if (typeof meta.fileName === 'string') cls.sourceFile = meta.fileName;
            } catch {
              // malformed metadata: ignore
            }
          }
        }
        continue;
      }
      first = false;
      const m = METHOD_RE.exec(line);
      if (!m) continue; // a field
      const member: R8Member = {
        obfStart: m[1] !== undefined ? Number(m[1]) : null,
        obfEnd: m[2] !== undefined ? Number(m[2]) : null,
        returnType: m[3]!,
        original: m[4]!,
        args: m[5]!,
        origStart: m[6] !== undefined ? Number(m[6]) : null,
        origEnd: m[7] !== undefined ? Number(m[7]) : null,
        obfuscated: m[8]!,
      };
      const list = cls.members.get(member.obfuscated);
      if (list) list.push(member);
      else cls.members.set(member.obfuscated, [member]);
    }
    if (this.parsed.size > 2000) this.parsed.clear();
    this.parsed.set(obfuscated, cls);
    return cls;
  }

  private sourceFileOf(originalClass: string): string | null {
    const obf = this.byOriginal.get(originalClass);
    return obf ? (this.classOf(obf)?.sourceFile ?? null) : null;
  }

  /**
   * Deobfuscates one frame (`a.b.c`, `a`, line 3). Inlined calls expand into several frames,
   * innermost first. Returns null when the class is not in the mapping.
   */
  deobfuscateFrame(className: string, method: string, line: number | null, file: string | null): DeobfuscatedFrame[] | null {
    const cls = this.classOf(className);
    if (!cls) return null;
    const members = cls.members.get(method) ?? [];
    const lineNo = line ?? 0;
    let matches = members.filter((m) => m.obfStart !== null && m.obfEnd !== null && m.obfStart <= lineNo && lineNo <= m.obfEnd);
    if (!matches.length) {
      const unranged = members.filter((m) => m.obfStart === null);
      const pool = unranged.length ? unranged : members;
      // Overloads that share an obfuscated name: keep the distinct original names.
      const seen = new Set<string>();
      matches = pool.filter((m) => (seen.has(m.original) ? false : (seen.add(m.original), true)));
      if (matches.length > 1) {
        const first = matches[0]!;
        return [this.frameFor(cls, { ...first, original: matches.map((m) => shortName(m.original)).join('|') }, line, file, false, true)];
      }
    }
    if (!matches.length) {
      return [{ className: cls.original, method, file: this.fileFor(cls.original, cls.sourceFile, file), line, inlined: false }];
    }
    return matches.map((m, i) => this.frameFor(cls, m, line, file, i < matches.length - 1, false));
  }

  private frameFor(cls: R8Class, m: R8Member, line: number | null, file: string | null, inlined: boolean, ambiguous: boolean): DeobfuscatedFrame {
    const dot = m.original.lastIndexOf('.');
    const className = dot > 0 && !ambiguous ? m.original.slice(0, dot) : cls.original;
    const method = dot > 0 && !ambiguous ? m.original.slice(dot + 1) : m.original;
    let orig: number | null = line;
    if (m.origStart !== null) {
      if (line !== null && m.obfStart !== null && m.origEnd !== null && m.obfEnd !== null && m.origEnd - m.origStart === m.obfEnd - m.obfStart) {
        orig = m.origStart + (line - m.obfStart);
      } else orig = m.origStart;
    }
    const sourceFile = className === cls.original ? cls.sourceFile : this.sourceFileOf(className);
    return { className, method, file: this.fileFor(className, sourceFile, file), line: orig, inlined };
  }

  private fileFor(className: string, sourceFile: string | null, frameFile: string | null): string | null {
    if (sourceFile) return sourceFile;
    if (frameFile && frameFile !== 'SourceFile' && frameFile !== 'Unknown Source' && !/^r8-map-id-/.test(frameFile)) return frameFile;
    const outer = className.slice(className.lastIndexOf('.') + 1).split('$')[0];
    return outer ? `${outer}.java` : frameFile;
  }

  /** Replaces obfuscated class names in a line of text (exception headers, "Caused by:" lines). */
  deobfuscateText(text: string): string {
    return text.replace(/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\b/g, (name) => this.originalClass(name) ?? name);
  }
}

const shortName = (qualified: string) => qualified.slice(qualified.lastIndexOf('.') + 1);
