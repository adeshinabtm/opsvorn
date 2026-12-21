// A small YAML emitter for showing JSON documents (kind examples) the way the server exports them.

const RESERVED = /^(?:true|false|null|yes|no|on|off|y|n|~)$/i;
const NUMBER_LIKE = /^[-+]?(?:\.?\d|0x|0o|\.inf|\.nan)/i;
const PLAIN = /^[A-Za-z0-9_/$][A-Za-z0-9_ ./@$%&*+=?(),'"<>^|~-]*$/;

function scalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v);
  if (s === '') return "''";
  const plain = PLAIN.test(s) && !RESERVED.test(s) && !NUMBER_LIKE.test(s) && !/\s$|: | #/.test(s) && !s.endsWith(':');
  return plain ? s : JSON.stringify(s);
}

const key = (k: string) => (/^[A-Za-z_][\w.-]*$/.test(k) ? k : JSON.stringify(k));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function block(s: string, pad: string): string[] {
  const head = s.endsWith('\n') ? '|' : '|-';
  const body = (s.endsWith('\n') ? s.slice(0, -1) : s).split('\n').map((l) => (l ? `${pad}  ${l}` : ''));
  return [head, ...body];
}

function emitValue(v: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent);
  if (Array.isArray(v)) {
    if (!v.length) return [`${pad}[]`];
    const out: string[] = [];
    for (const item of v) {
      if (isObject(item) && Object.keys(item).length) {
        const lines = emitValue(item, indent + 2);
        out.push(`${pad}- ${lines[0]!.slice(indent + 2)}`, ...lines.slice(1));
      } else if (Array.isArray(item) && item.length) {
        const lines = emitValue(item, indent + 2);
        out.push(`${pad}- ${lines[0]!.slice(indent + 2)}`, ...lines.slice(1));
      } else if (typeof item === 'string' && item.includes('\n')) {
        const [head, ...body] = block(item, pad);
        out.push(`${pad}- ${head}`, ...body);
      } else out.push(`${pad}- ${isObject(item) ? '{}' : Array.isArray(item) ? '[]' : scalar(item)}`);
    }
    return out;
  }
  if (isObject(v)) {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    if (!entries.length) return [`${pad}{}`];
    const out: string[] = [];
    for (const [k, x] of entries) {
      if ((isObject(x) && Object.keys(x).length) || (Array.isArray(x) && x.length)) {
        out.push(`${pad}${key(k)}:`, ...emitValue(x, indent + 2));
      } else if (typeof x === 'string' && x.includes('\n')) {
        const [head, ...body] = block(x, pad);
        out.push(`${pad}${key(k)}: ${head}`, ...body);
      } else out.push(`${pad}${key(k)}: ${isObject(x) ? '{}' : Array.isArray(x) ? '[]' : scalar(x)}`);
    }
    return out;
  }
  return [`${pad}${scalar(v)}`];
}

/** One YAML document per value, separated by `---`. */
export function toYaml(docs: unknown[]): string {
  return docs.map((d) => `${emitValue(d, 0).join('\n')}\n`).join('---\n');
}
