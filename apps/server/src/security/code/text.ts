// Text helpers for the code scanners: a small lexer that blanks comments and string contents
// (so regex rules can be comment- and string-aware), line lookups, globs, entropy and languages.
import type { CodeLanguage } from '../../shared/codesec';

export interface MaskedSource {
  /** Comments replaced by spaces; strings kept. Same length and line breaks as the input. */
  code: string;
  /** Comments and string contents replaced by spaces (quotes and interpolations kept). */
  bare: string;
  /** Comment text by 1-based line. */
  comments: Map<number, string>;
}

interface LexSpec {
  lineComments: string[];
  blockComments: Array<[string, string]>;
  quotes: string[];
  /** Python triple quotes / Java text blocks. */
  triple: boolean;
  /** Character that opens an interpolating string and the interpolation opener inside it. */
  interp: Record<string, string>;
  /** Quotes whose contents have no escapes (Go raw strings). */
  raw: string[];
  regexLiterals: boolean;
  rubyBlocks: boolean;
  heredocs: boolean;
  pythonPrefixes: boolean;
  /** Plain quoted strings may span lines (Ruby). */
  multiline: boolean;
}

const C_LIKE: LexSpec = {
  lineComments: ['//'],
  blockComments: [['/*', '*/']],
  quotes: ['"', "'"],
  triple: false,
  interp: {},
  raw: [],
  regexLiterals: false,
  rubyBlocks: false,
  heredocs: false,
  pythonPrefixes: false,
  multiline: false,
};

const SPECS: Record<string, LexSpec> = {
  javascript: { ...C_LIKE, quotes: ['"', "'", '`'], interp: { '`': '${' }, regexLiterals: true },
  typescript: { ...C_LIKE, quotes: ['"', "'", '`'], interp: { '`': '${' }, regexLiterals: true },
  go: { ...C_LIKE, quotes: ['"', "'", '`'], raw: ['`'] },
  java: { ...C_LIKE, triple: true },
  python: { ...C_LIKE, lineComments: ['#'], blockComments: [], triple: true, interp: {}, pythonPrefixes: true },
  ruby: { ...C_LIKE, lineComments: ['#'], blockComments: [], quotes: ['"', "'", '`'], interp: { '"': '#{', '`': '#{' }, rubyBlocks: true, heredocs: true, multiline: true },
};

const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);

function isIdent(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/** Blanks comments (both views) and string contents (bare view), keeping offsets and line breaks. */
export function maskSource(text: string, language: CodeLanguage): MaskedSource {
  const spec = SPECS[language];
  const comments = new Map<number, string>();
  if (!spec) return { code: text, bare: text, comments };
  const n = text.length;
  const code = text.split('');
  const bare = text.split('');
  let line = 1;
  const blank = (arr: string[], from: number, to: number) => {
    for (let k = from; k < to; k++) if (arr[k] !== '\n' && arr[k] !== '\r') arr[k] = ' ';
  };
  const addComment = (from: number, to: number) => {
    let l = line;
    let start = from;
    for (let k = from; k <= to; k++) {
      if (k === to || text[k] === '\n') {
        const piece = text.slice(start, k).trim();
        if (piece) comments.set(l, comments.has(l) ? `${comments.get(l)} ${piece}` : piece);
        l++;
        start = k + 1;
      }
    }
  };
  const countLines = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (text[k] === '\n') line++;
  };

  type StrMode = { quote: string; triple: boolean; interp: string | null; raw: boolean; heredoc: string | null };
  const suspended: Array<{ mode: StrMode; depth: number }> = [];
  let depth = 0;
  let lastSig = '';
  let lastWord = '';
  let pendingHeredoc: { id: string; interp: boolean } | null = null;
  let i = 0;

  const runString = (mode: StrMode): void => {
    // i points at the first content character.
    while (i < n) {
      const ch = text[i]!;
      if (mode.heredoc) {
        // A heredoc ends at a line whose trimmed content is the terminator.
        if (ch === '\n') {
          const eol = text.indexOf('\n', i + 1);
          const next = text.slice(i + 1, eol < 0 ? n : eol).trim();
          line++;
          if (next === mode.heredoc) {
            i = eol < 0 ? n : eol;
            return;
          }
          i++;
          continue;
        }
      }
      if (!mode.raw && ch === '\\') {
        bare[i] = ' ';
        if (i + 1 < n && text[i + 1] !== '\n') bare[i + 1] = ' ';
        else if (text[i + 1] === '\n') line++;
        i += 2;
        continue;
      }
      if (!mode.heredoc) {
        if (mode.triple ? text.startsWith(mode.quote.repeat(3), i) : ch === mode.quote) {
          i += mode.triple ? 3 : 1;
          return;
        }
      }
      if (mode.interp && text.startsWith(mode.interp, i)) {
        if (mode.interp === '{' && text[i + 1] === '{') {
          bare[i] = ' ';
          bare[i + 1] = ' ';
          i += 2;
          continue;
        }
        suspended.push({ mode, depth });
        depth = 0;
        i += mode.interp.length;
        return;
      }
      if (ch === '\n') {
        line++;
        // Single-line strings cannot span lines: recover at the line break.
        if (!mode.triple && !mode.heredoc && mode.quote !== '`' && !spec.multiline) {
          i++;
          return;
        }
        i++;
        continue;
      }
      bare[i] = ' ';
      i++;
    }
  };

  const startString = (quote: string, triple: boolean, prefix: string): void => {
    let interp: string | null = spec.interp[quote] ?? null;
    let raw = spec.raw.includes(quote);
    if (spec.pythonPrefixes) {
      const p = prefix.toLowerCase();
      if (p.includes('f')) interp = '{';
      if (p.includes('r')) raw = true;
    }
    i += triple ? 3 : 1;
    runString({ quote, triple, interp, raw, heredoc: null });
  };

  while (i < n) {
    const ch = text[i]!;
    if (ch === '\n') {
      line++;
      if (pendingHeredoc) {
        const h = pendingHeredoc;
        pendingHeredoc = null;
        i++;
        runString({ quote: '', triple: false, interp: h.interp ? '#{' : null, raw: !h.interp, heredoc: h.id });
        continue;
      }
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    // Ruby =begin/=end block comments at the start of a line.
    if (spec.rubyBlocks && ch === '=' && (i === 0 || text[i - 1] === '\n') && text.startsWith('=begin', i)) {
      const end = text.indexOf('\n=end', i);
      const stop = end < 0 ? n : text.indexOf('\n', end + 1) < 0 ? n : text.indexOf('\n', end + 1);
      addComment(i, stop);
      blank(code, i, stop);
      blank(bare, i, stop);
      countLines(i, stop);
      i = stop;
      continue;
    }
    const lc = spec.lineComments.find((c) => text.startsWith(c, i));
    if (lc) {
      const eol = text.indexOf('\n', i);
      const stop = eol < 0 ? n : eol;
      addComment(i + lc.length, stop);
      blank(code, i, stop);
      blank(bare, i, stop);
      i = stop;
      continue;
    }
    const bc = spec.blockComments.find(([open]) => text.startsWith(open, i));
    if (bc) {
      const end = text.indexOf(bc[1], i + bc[0].length);
      const stop = end < 0 ? n : end + bc[1].length;
      addComment(i + bc[0].length, end < 0 ? n : end);
      blank(code, i, stop);
      blank(bare, i, stop);
      countLines(i, stop);
      i = stop;
      continue;
    }
    if (spec.heredocs && ch === '<' && text[i + 1] === '<') {
      const m = /^<<([~-]?)(['"]?)([A-Z_][A-Z0-9_]*)\2/.exec(text.slice(i, i + 64));
      if (m) {
        pendingHeredoc = { id: m[3]!, interp: m[2] !== "'" };
        i += m[0].length;
        lastSig = 'x';
        continue;
      }
    }
    if (spec.quotes.includes(ch)) {
      let prefix = '';
      if (spec.pythonPrefixes) {
        let k = i - 1;
        while (k >= 0 && /[rRbBfFuU]/.test(text[k]!) && i - k <= 2) k--;
        if (k < 0 || !isIdent(text[k])) prefix = text.slice(k + 1, i);
      }
      const triple = spec.triple && (ch === '"' || spec.pythonPrefixes) && text.startsWith(ch.repeat(3), i);
      startString(ch, triple, prefix);
      lastSig = 'x';
      lastWord = '';
      continue;
    }
    if (spec.regexLiterals && ch === '/') {
      const prevIsValue = /[A-Za-z0-9_$)\]]/.test(lastSig) && !KEYWORDS_BEFORE_REGEX.has(lastWord);
      if (!prevIsValue) {
        // Regex literal: blank its body in the bare view.
        let k = i + 1;
        let inClass = false;
        while (k < n && text[k] !== '\n') {
          const c = text[k]!;
          if (c === '\\') {
            k += 2;
            continue;
          }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) break;
          k++;
        }
        if (k < n && text[k] === '/') {
          blank(bare, i + 1, k);
          i = k + 1;
          while (i < n && /[a-z]/.test(text[i]!)) i++;
          lastSig = 'x';
          lastWord = '';
          continue;
        }
      }
    }
    if (suspended.length > 0) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        if (depth === 0) {
          const top = suspended.pop()!;
          depth = top.depth;
          i++;
          runString(top.mode);
          lastSig = 'x';
          continue;
        }
        depth--;
      }
    }
    if (isIdent(ch)) {
      let k = i;
      while (k < n && isIdent(text[k])) k++;
      lastWord = text.slice(i, k);
      lastSig = text[k - 1]!;
      i = k;
      continue;
    }
    lastSig = ch;
    lastWord = '';
    i++;
  }
  return { code: code.join(''), bare: bare.join(''), comments };
}

/** Offsets of the first character of every line. */
export function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}

/** 1-based line and column of an offset. */
export function positionAt(starts: number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: offset - starts[lo]! + 1 };
}

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Collapses whitespace so fingerprints survive re-indentation. */
export function normalizeSnippet(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, 400);
}

const globCache = new Map<string, RegExp>();

/** Glob to RegExp: `**` spans directories, `*` and `?` stay within a segment, `{a,b}` alternates. */
export function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob);
  if (cached) return cached;
  let re = '';
  let i = 0;
  let inGroup = false;
  while (i < glob.length) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 3 : 2;
        continue;
      }
      re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      re += '(?:';
      inGroup = true;
    } else if (c === '}' && inGroup) {
      re += ')';
      inGroup = false;
    } else if (c === ',' && inGroup) re += '|';
    else re += c.replace(/[.+^$|()[\]\\]/g, '\\$&');
    i++;
  }
  const out = new RegExp(`^${re}$`);
  if (globCache.size > 500) globCache.clear();
  globCache.set(glob, out);
  return out;
}

/** gitignore-flavoured matching: a glob without a slash matches any path segment run (basename or directory). */
export function matchGlob(path: string, glob: string): boolean {
  const g = glob.replace(/^\.?\//, '').replace(/\/$/, '/**');
  if (!g.includes('/')) {
    const re = globToRegExp(g);
    return path.split('/').some((seg) => re.test(seg));
  }
  return globToRegExp(g).test(path) || globToRegExp(`**/${g}`).test(path);
}

const EXT_LANG: Record<string, CodeLanguage> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  pyw: 'python',
  go: 'go',
  java: 'java',
  rb: 'ruby',
  rake: 'ruby',
  gemspec: 'ruby',
};

export function detectLanguage(path: string): CodeLanguage {
  const base = path.split('/').pop() ?? path;
  if (base === 'Rakefile' || base === 'Gemfile') return 'ruby';
  if (base.endsWith('.d.ts')) return 'other';
  const ext = base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
  return EXT_LANG[ext] ?? 'other';
}

export function extOf(path: string): string {
  const base = path.split('/').pop() ?? path;
  return base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
}

/** Paths a test fixture or test suite lives under (used for the "used in tests" hint and severity). */
export function isTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec|fixtures?|testdata|e2e)(\/|$)|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i.test(path);
}

/** Trims a code line for display. */
export function clip(s: string, max = 200): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
