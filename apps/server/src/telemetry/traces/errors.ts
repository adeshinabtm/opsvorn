// Error tracking: groups error spans into issues by a fingerprint of the service, the error type
// and the top in-app stack frames (normalized so line numbers, addresses and ids don't split issues).
// Errors without a stack trace are grouped by type, a normalized message pattern and the resource.
import { createHash } from 'node:crypto';

export interface StackFrame {
  /** The frame as written, trimmed. */
  raw: string;
  /** Normalized frame used in fingerprints (no line/column numbers, addresses or ids). */
  normalized: string;
  fn: string | null;
  file: string | null;
  line: number | null;
  inApp: boolean;
}

const LIBRARY_PATTERNS = [
  /node_modules[\\/]/,
  /\bnode:/,
  /^internal[\\/]/,
  /[\\/]internal[\\/](process|modules|timers|streams)/,
  /site-packages[\\/]/,
  /dist-packages[\\/]/,
  /[\\/]lib[\\/]python\d/,
  // Console-script wrappers (gunicorn, celery, uvicorn) in virtualenvs and system bin folders.
  /[\\/](\.?venvs?|virtualenvs)[\\/]/,
  /^[\\/]usr[\\/](local[\\/])?bin[\\/]/,
  /[\\/]usr[\\/](lib|local[\\/]lib)[\\/]/,
  /\bgems[\\/]/,
  /[\\/]ruby[\\/]\d/,
  /[\\/]go[\\/]pkg[\\/]mod[\\/]/,
  /[\\/]usr[\\/]local[\\/]go[\\/]src[\\/]/,
  /^runtime[\\/.]/,
  /[\\/]vendor[\\/]/,
  /^(java|javax|jdk|sun|kotlin|scala|com\.sun|org\.springframework|org\.apache|io\.netty|reactor\.|okhttp3)\./,
  /^(System|Microsoft)\./,
  /<anonymous>|\[native code\]|<frozen /,
];

const FRAME_PATTERNS: Array<{ re: RegExp; parse: (m: RegExpExecArray) => { fn: string | null; file: string | null; line: number | null } }> = [
  // V8 / .NET: "at fn (file:line:col)", "at file:line:col", "at Ns.Type.Method() in /src/File.cs:line 42"
  { re: /^at\s+(?:async\s+)?(.+?)\s+\((.+?)(?::(\d+))?(?::\d+)?\)$/, parse: (m) => ({ fn: m[1]!, file: m[2]!, line: m[3] ? Number(m[3]) : null }) },
  { re: /^at\s+(.+?)\s+in\s+(.+?):line\s+(\d+)$/, parse: (m) => ({ fn: m[1]!, file: m[2]!, line: Number(m[3]) }) },
  { re: /^at\s+(?:async\s+)?((?:file:\/\/|\/|[A-Za-z]:\\|\.{1,2}\/)[^\s]+?):(\d+)(?::\d+)?$/, parse: (m) => ({ fn: null, file: m[1]!, line: Number(m[2]) }) },
  // Java / Kotlin: "at com.acme.Foo.bar(Foo.java:42)"
  { re: /^at\s+([\w$.<>/]+)\((.*?)(?::(\d+))?\)$/, parse: (m) => ({ fn: m[1]!, file: m[2]!, line: m[3] ? Number(m[3]) : null }) },
  // Python: 'File "/app/x.py", line 10, in handler'
  { re: /^File\s+"(.+?)",\s+line\s+(\d+)(?:,\s+in\s+(.+))?$/, parse: (m) => ({ fn: m[3] ?? null, file: m[1]!, line: Number(m[2]) }) },
  // Ruby: "/app/models/user.rb:42:in `save'"
  { re: /^(.+?\.rb):(\d+):in\s+[`'](.+?)'$/, parse: (m) => ({ fn: m[3]!, file: m[1]!, line: Number(m[2]) }) },
  // Go: "\t/app/main.go:42 +0x1d" (the function is on the previous line)
  { re: /^(\S+\.go):(\d+)(?:\s+\+0x[0-9a-f]+)?$/i, parse: (m) => ({ fn: null, file: m[1]!, line: Number(m[2]) }) },
  // PHP: "#0 /app/src/Foo.php(42): Foo->bar()"
  { re: /^#\d+\s+(.+?)\((\d+)\):\s+(.+)$/, parse: (m) => ({ fn: m[3]!, file: m[1]!, line: Number(m[2]) }) },
];

function normalizeFn(fn: string | null): string | null {
  if (!fn) return null;
  return fn
    .replace(/0x[0-9a-f]+/gi, '')
    .replace(/\([^()]*\)$/, '')
    .replace(/\$\$Lambda\$\d+\/0x[0-9a-f]+/g, '$$Lambda')
    .replace(/\$\d+/g, '$')
    .replace(/\[as [^\]]+\]/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeFile(file: string | null): string | null {
  if (!file) return null;
  return file
    .replace(/^file:\/\//, '')
    .replace(/\?.*$/, '')
    .replace(/:\d+(:\d+)?$/, '')
    .replace(/[0-9a-f]{8,}/gi, '#')
    .replace(/\b\d+\b/g, '#')
    .trim();
}

function isLibrary(raw: string, file: string | null, fn: string | null): boolean {
  const subject = [file, fn, raw].filter(Boolean) as string[];
  return subject.some((s) => LIBRARY_PATTERNS.some((re) => re.test(s)));
}

/** Parses a stack trace (V8, Java, Python, Ruby, Go, .NET, PHP) into frames, innermost first. */
export function parseStack(stack: string | null | undefined): StackFrame[] {
  if (!stack) return [];
  const lines = stack.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 400);
  const python = lines.some((l) => /^Traceback \(most recent call last\)/.test(l)) || lines.some((l) => /^File\s+".+",\s+line\s+\d+/.test(l));
  const frames: StackFrame[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const { re, parse } of FRAME_PATTERNS) {
      const m = re.exec(line);
      if (!m) continue;
      let { fn, file, line: lineNo } = parse(m);
      // Go prints "pkg.fn(args)" on the line before the file position.
      if (!fn && /\.go$/.test(file ?? '') && i > 0 && !/\.go:\d+/.test(lines[i - 1]!)) fn = lines[i - 1]!.replace(/\([^()]*\)$/, '');
      const nfn = normalizeFn(fn);
      const nfile = normalizeFile(file);
      frames.push({
        raw: line,
        normalized: [nfn, nfile].filter(Boolean).join(' @ ') || line.replace(/\d+/g, '#'),
        fn: nfn,
        file: file ?? null,
        line: lineNo,
        inApp: !isLibrary(line, file, fn),
      });
      break;
    }
  }
  return python ? frames.reverse() : frames;
}

/** Replaces variable parts of an error message (ids, numbers, addresses, emails, quoted values). */
export function normalizeMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi, '<uuid>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<ip>')
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]*\d[0-9a-f]*\b/gi, (m) => (m.length >= 8 ? '<hex>' : m))
    .replace(/\d+(\.\d+)?/g, '<n>')
    .replace(/"[^"]{24,}"|'[^']{24,}'/g, '<str>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export interface Fingerprint {
  fingerprint: string;
  culprit: string | null;
  frames: StackFrame[];
}

/**
 * Fingerprint of an error occurrence: service + type + the top five in-app frames (or the top three
 * frames when none are in-app); without a stack, service + type + message pattern + resource.
 */
export function fingerprintError(e: { service: string; type: string; message: string; stack: string | null; resource: string }): Fingerprint {
  const frames = parseStack(e.stack);
  const inApp = frames.filter((f) => f.inApp);
  const top = (inApp.length ? inApp : frames).slice(0, inApp.length ? 5 : 3);
  const parts = top.length ? [e.service, e.type, ...top.map((f) => f.normalized)] : [e.service, e.type, normalizeMessage(e.message), e.resource];
  const fingerprint = createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 24);
  const culpritFrame = inApp[0] ?? frames[0];
  const culprit = culpritFrame ? [culpritFrame.fn, culpritFrame.file ? shortFile(culpritFrame.file) : null].filter(Boolean).join(' in ') || culpritFrame.raw : e.resource || null;
  return { fingerprint, culprit: culprit ? culprit.slice(0, 300) : null, frames };
}

function shortFile(file: string): string {
  const clean = file.replace(/^file:\/\//, '').replace(/:\d+(:\d+)?$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.slice(-3).join('/');
}

// Frame normalization shared with unified error tracking (telemetry/errors), so its default
// fingerprints match the APM ones.
export { normalizeFn, normalizeFile, isLibrary, shortFile };
