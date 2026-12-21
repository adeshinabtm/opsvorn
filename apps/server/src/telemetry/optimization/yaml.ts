// Line-based YAML edits for manifests and Helm values: find a workload's container in a
// (multi-document) file and rewrite its `resources` block, keeping comments, key order, quoting and
// everything else in the file as it was. Handles block and flow ({}) styles; not a full YAML parser.

export interface ResourceValues {
  /** A quantity sets the key, null removes it, undefined leaves it alone. */
  cpu?: string | null;
  memory?: string | null;
}

export interface ResourceEdit {
  requests: ResourceValues;
  limits: ResourceValues;
}

interface Range {
  start: number;
  end: number;
}

const indentOf = (line: string) => line.length - line.trimStart().length;
const isBlank = (line: string) => {
  const t = line.trim();
  return t === '' || t.startsWith('#');
};
const DOC_SEP = /^---(\s|$)/;
const DOC_END = /^\.\.\.(\s|$)/;

/** Splits a value from its trailing comment: `"6"   # six cores` -> ['"6"', '   # six cores']. */
function splitComment(rest: string): [string, string] {
  let quote: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(rest[i - 1]!))) {
      let j = i;
      while (j > 0 && /\s/.test(rest[j - 1]!)) j--;
      return [rest.slice(0, j), rest.slice(j)];
    }
  }
  return [rest.trimEnd(), rest.slice(rest.trimEnd().length)];
}

const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2');

/** Matches `key: value` at a position; returns the value text (without comment) or null. */
function keyValue(line: string, key: string): { value: string; comment: string } | null {
  const t = line.trimStart();
  const m = new RegExp(`^(?:"${key}"|'${key}'|${key})\\s*:(?:\\s+(.*)|\\s*)$`).exec(t);
  if (!m) return null;
  const [value, comment] = splitComment(m[1] ?? '');
  return { value: value.trim(), comment };
}

export function splitDocuments(lines: string[]): Range[] {
  const docs: Range[] = [];
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    if (DOC_SEP.test(lines[i]!) || DOC_END.test(lines[i]!)) {
      if (i > start) docs.push({ start, end: i });
      start = i + 1;
    }
  }
  if (start < lines.length) docs.push({ start, end: lines.length });
  return docs;
}

/** The block under `key` at `indent` inside a range: [line of the key, children range, child indent]. */
function findKey(lines: string[], range: Range, key: string, indent: number | null): { line: number; block: Range; childIndent: number | null } | null {
  for (let i = range.start; i < range.end; i++) {
    const line = lines[i]!;
    if (isBlank(line)) continue;
    const ind = indentOf(line);
    if (indent !== null && ind !== indent) continue;
    if (!keyValue(line, key)) continue;
    let end = i + 1;
    let childIndent: number | null = null;
    while (end < range.end) {
      const l = lines[end]!;
      if (!isBlank(l)) {
        const li = indentOf(l);
        const seqAtSameIndent = li === ind && l.trimStart().startsWith('- ');
        if (li <= ind && !seqAtSameIndent) break;
        if (childIndent === null) childIndent = li;
      }
      end++;
    }
    // Trailing comments and blank lines belong to whatever follows.
    while (end > i + 1 && isBlank(lines[end - 1]!) && (lines[end - 1]!.trim() === '' || indentOf(lines[end - 1]!) <= ind)) end--;
    return { line: i, block: { start: i + 1, end }, childIndent };
  }
  return null;
}

/** Follows a key path from the top of a document. */
function findPath(lines: string[], doc: Range, path: string[]): { line: number; block: Range; childIndent: number | null } | null {
  let range = doc;
  let indent: number | null = 0;
  let found: ReturnType<typeof findKey> = null;
  for (const key of path) {
    found = findKey(lines, range, key, indent);
    if (!found) return null;
    range = found.block;
    indent = found.childIndent;
  }
  return found;
}

export interface DocInfo {
  range: Range;
  kind: string | null;
  name: string | null;
  namespace: string | null;
}

export function describeDocuments(lines: string[]): DocInfo[] {
  return splitDocuments(lines).map((range) => {
    let kind: string | null = null;
    for (let i = range.start; i < range.end; i++) {
      if (indentOf(lines[i]!) !== 0) continue;
      const kv = keyValue(lines[i]!, 'kind');
      if (kv) {
        kind = unquote(kv.value);
        break;
      }
    }
    const meta = findPath(lines, range, ['metadata']);
    let name: string | null = null;
    let namespace: string | null = null;
    if (meta) {
      const n = findKey(lines, meta.block, 'name', meta.childIndent);
      const ns = findKey(lines, meta.block, 'namespace', meta.childIndent);
      if (n) name = unquote(keyValue(lines[n.line]!, 'name')!.value);
      if (ns) namespace = unquote(keyValue(lines[ns.line]!, 'namespace')!.value);
    }
    return { range, kind, name, namespace };
  });
}

const CONTAINER_PATHS: Record<string, string[]> = {
  Pod: ['spec', 'containers'],
  CronJob: ['spec', 'jobTemplate', 'spec', 'template', 'spec', 'containers'],
};
const containersPath = (kind: string) => CONTAINER_PATHS[kind] ?? ['spec', 'template', 'spec', 'containers'];

/** Items of a block sequence: each item's range and the indent of its keys. */
function sequenceItems(lines: string[], block: Range): Array<{ range: Range; keyIndent: number; dashLine: number }> {
  const items: Array<{ range: Range; keyIndent: number; dashLine: number }> = [];
  let dashIndent: number | null = null;
  for (let i = block.start; i < block.end; i++) {
    const line = lines[i]!;
    if (isBlank(line)) continue;
    const ind = indentOf(line);
    const t = line.trimStart();
    if (dashIndent === null && t.startsWith('-')) dashIndent = ind;
    if (ind === dashIndent && (t === '-' || t.startsWith('- '))) {
      if (items.length) items[items.length - 1]!.range.end = i;
      const after = t.slice(1);
      const keyIndent = ind + 1 + (after.length - after.trimStart().length || 1);
      items.push({ range: { start: i, end: block.end }, keyIndent, dashLine: i });
    }
  }
  for (const it of items) while (it.range.end > it.range.start + 1 && isBlank(lines[it.range.end - 1]!)) it.range.end--;
  return items;
}

/** The text of a line with its leading "- " replaced by spaces, so the first key reads like the others. */
const itemLine = (lines: string[], i: number, dashLine: number) => {
  const l = lines[i]!;
  if (i !== dashLine) return l;
  const ind = indentOf(l);
  return `${' '.repeat(ind)} ${l.slice(ind + 1)}`;
};

function findContainer(lines: string[], doc: DocInfo, container: string) {
  if (!doc.kind) return null;
  const list = findPath(lines, doc.range, containersPath(doc.kind));
  if (!list) return null;
  for (const item of sequenceItems(lines, list.block)) {
    for (let i = item.range.start; i < item.range.end; i++) {
      const l = itemLine(lines, i, item.dashLine);
      if (indentOf(l) !== item.keyIndent) continue;
      const kv = keyValue(l, 'name');
      if (kv && unquote(kv.value) === container) return item;
    }
  }
  return null;
}

const quoteLike = (old: string, value: string) => {
  const q = /^(['"]).*\1$/.exec(old.trim())?.[1];
  return q ? `${q}${value}${q}` : value;
};

/** Renders a resources block at an indent (two-space nesting). */
function renderResources(indent: number, edit: ResourceEdit, step = 2): string[] {
  const pad = ' '.repeat(indent);
  const out = [`${pad}resources:`];
  for (const section of ['requests', 'limits'] as const) {
    const vals = edit[section];
    const keys = (['cpu', 'memory'] as const).filter((k) => typeof vals[k] === 'string');
    if (!keys.length) continue;
    out.push(`${pad}${' '.repeat(step)}${section}:`);
    for (const k of keys) out.push(`${pad}${' '.repeat(step * 2)}${k}: ${vals[k]}`);
  }
  if (out.length === 1) out[0] = `${pad}resources: {}`;
  return out;
}

/** Applies a ResourceEdit to the `resources` mapping whose key line is `keyLine`. */
function editResourcesBlock(lines: string[], keyLine: number, block: Range, childIndent: number | null, edit: ResourceEdit, step: number) {
  const ind = indentOf(lines[keyLine]!);
  const kv = keyValue(lines[keyLine]!, 'resources');
  if (kv && kv.value) {
    // Flow style (`resources: {}` or `{requests: {...}}`): rewrite as a block, keeping the comment.
    const rendered = renderResources(ind, mergeFlow(kv.value, edit), step);
    rendered[0] += kv.comment;
    lines.splice(keyLine, 1, ...rendered);
    return;
  }
  const sub = childIndent ?? ind + step;
  // Each edit carries the line it touches; they run bottom-up so earlier line numbers stay valid.
  const ops: Array<{ pos: number; run: () => void }> = [];
  for (const section of ['requests', 'limits'] as const) {
    const vals = edit[section];
    const found = findKey(lines, block, section, sub);
    const toSet = (['cpu', 'memory'] as const).filter((k) => typeof vals[k] === 'string');
    if (!found) {
      if (!toSet.length) continue;
      const rendered = renderResources(sub - step, { requests: {}, limits: {}, [section]: vals } as ResourceEdit, step).slice(1);
      const pos = section === 'requests' ? block.start : block.end;
      ops.push({ pos, run: () => lines.splice(pos, 0, ...rendered) });
      continue;
    }
    const fkv = keyValue(lines[found.line]!, section)!;
    if (fkv.value) {
      const next = parseFlow(fkv.value);
      for (const k of ['cpu', 'memory'] as const) {
        if (vals[k] === null) delete next[k];
        else if (typeof vals[k] === 'string') next[k] = vals[k]!;
      }
      const keys = Object.keys(next);
      const line = found.line;
      ops.push({
        pos: line,
        run: () => {
          if (!keys.length) lines.splice(line, 1);
          else lines.splice(line, 1, `${' '.repeat(sub)}${section}:${fkv.comment}`, ...keys.map((k) => `${' '.repeat(sub + step)}${k}: ${next[k]}`));
        },
      });
      continue;
    }
    const leaf = found.childIndent ?? sub + step;
    const present = new Set<string>();
    let lastKey = found.line;
    let keyCount = 0;
    const removals: number[] = [];
    for (let i = found.block.start; i < found.block.end; i++) {
      if (isBlank(lines[i]!) || indentOf(lines[i]!) !== leaf) continue;
      lastKey = i;
      keyCount++;
      for (const k of ['cpu', 'memory'] as const) {
        const ckv = keyValue(lines[i]!, k);
        if (!ckv) continue;
        present.add(k);
        if (vals[k] === null) removals.push(i);
        else if (typeof vals[k] === 'string') {
          const idx = i;
          ops.push({ pos: idx, run: () => void (lines[idx] = `${' '.repeat(leaf)}${k}: ${quoteLike(ckv.value, vals[k]!)}${ckv.comment}`) });
        }
      }
    }
    const missing = toSet.filter((k) => !present.has(k));
    if (missing.length) {
      const pos = lastKey + 1;
      ops.push({ pos, run: () => lines.splice(pos, 0, ...missing.map((k) => `${' '.repeat(leaf)}${k}: ${vals[k]}`)) });
    }
    if (removals.length && keyCount === removals.length && !missing.length) {
      const from = found.line;
      const to = found.block.end;
      ops.push({ pos: from, run: () => lines.splice(from, to - from) });
    } else {
      for (const r of removals) ops.push({ pos: r, run: () => lines.splice(r, 1) });
    }
  }
  const order = ops.map((op, i) => ({ ...op, i }));
  order.sort((a, b) => b.pos - a.pos || b.i - a.i);
  for (const op of order) op.run();
}

/** Parses a one-line flow mapping like `{cpu: 100m, memory: "128Mi"}` (no nesting). */
function parseFlow(text: string): Record<string, string> {
  const t = text.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return {};
  const out: Record<string, string> = {};
  for (const part of t.slice(1, -1).split(',')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const k = unquote(part.slice(0, i));
    if (k) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/** Merges a flow-style resources value (`{}` or `{requests: {cpu: 1}}`) with an edit. */
function mergeFlow(text: string, edit: ResourceEdit): ResourceEdit {
  const out: ResourceEdit = { requests: {}, limits: {} };
  for (const section of ['requests', 'limits'] as const) {
    const m = new RegExp(`${section}\\s*:\\s*(\\{[^}]*\\})`).exec(text);
    const current = m ? parseFlow(m[1]!) : {};
    for (const k of ['cpu', 'memory'] as const) {
      const v = edit[section][k];
      if (v === null) continue;
      if (typeof v === 'string') out[section][k] = v;
      else if (current[k] !== undefined) out[section][k] = current[k];
    }
  }
  return out;
}

/** Detects the indentation step a file uses (2 by default). */
function indentStep(lines: string[]): number {
  for (const l of lines) {
    const ind = indentOf(l);
    if (ind > 0 && !isBlank(l)) return Math.min(ind, 4);
  }
  return 2;
}

/** Sets `resources` of a container item (inserting the block after `image:` when missing). */
function setContainerResources(lines: string[], item: { range: Range; keyIndent: number; dashLine: number }, edit: ResourceEdit, step: number) {
  let resourcesLine = -1;
  let anchor = item.range.start;
  for (let i = item.range.start; i < item.range.end; i++) {
    const l = itemLine(lines, i, item.dashLine);
    if (isBlank(l) || indentOf(l) !== item.keyIndent) continue;
    if (keyValue(l, 'resources')) resourcesLine = i;
    if (keyValue(l, 'image') || keyValue(l, 'name')) anchor = i;
  }
  if (resourcesLine < 0) {
    lines.splice(anchor + 1, 0, ...renderResources(item.keyIndent, edit, step));
    return;
  }
  if (resourcesLine === item.dashLine) {
    // `- resources: ...` as the first key: edit it like the other keys, then put the dash back.
    const dashIndent = indentOf(lines[resourcesLine]!);
    lines[resourcesLine] = itemLine(lines, resourcesLine, item.dashLine);
    const found = findKey(lines, item.range, 'resources', item.keyIndent)!;
    editResourcesBlock(lines, resourcesLine, found.block, found.childIndent, edit, step);
    const first = lines[resourcesLine]!;
    lines[resourcesLine] = `${first.slice(0, dashIndent)}-${first.slice(dashIndent + 1)}`;
    return;
  }
  const found = findKey(lines, { start: resourcesLine, end: item.range.end }, 'resources', item.keyIndent)!;
  editResourcesBlock(lines, resourcesLine, found.block, found.childIndent, edit, step);
}

export interface ManifestTarget {
  kind: string;
  name: string;
  namespace: string | null;
  containers: Record<string, ResourceEdit>;
  /** Sets spec.replicas when given (skipped when the document has no replicas key and the HPA owns it). */
  replicas?: number | null;
}

export interface EditResult {
  text: string;
  /** Containers found and edited. */
  edited: string[];
  replicas: boolean;
}

/** Edits the matching workload document of a manifest file; null when the file has no such workload. */
export function editManifest(text: string, target: ManifestTarget): EditResult | null {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const step = indentStep(lines);
  const docs = describeDocuments(lines);
  const doc = docs
    .filter((d) => d.kind === target.kind && d.name === target.name && (d.namespace === null || target.namespace === null || d.namespace === target.namespace))
    .at(0);
  if (!doc) return null;
  const edited: string[] = [];
  // Work from the last container to the first so line numbers of earlier ones stay valid.
  const found = Object.keys(target.containers)
    .map((name) => ({ name, item: findContainer(lines, doc, name) }))
    .filter((f): f is { name: string; item: NonNullable<ReturnType<typeof findContainer>> } => f.item !== null)
    .sort((a, b) => b.item.range.start - a.item.range.start);
  for (const f of found) {
    setContainerResources(lines, f.item, target.containers[f.name]!, step);
    edited.push(f.name);
  }
  let replicas = false;
  if (target.replicas !== undefined && target.replicas !== null) {
    const fresh = describeDocuments(lines).find((d) => d.range.start === doc.range.start) ?? doc;
    const r = findPath(lines, fresh.range, ['spec', 'replicas']);
    if (r) {
      const kv = keyValue(lines[r.line]!, 'replicas')!;
      lines[r.line] = `${' '.repeat(indentOf(lines[r.line]!))}replicas: ${target.replicas}${kv.comment}`;
      replicas = true;
    }
  }
  return { text: lines.join(eol), edited: edited.reverse(), replicas };
}

/** Edits a `resources` block in a Helm values file: under one of `keys`, or at the top level. */
export function editValues(text: string, keys: string[], edit: ResourceEdit, opts: { topLevel: boolean; replicas?: number | null }): EditResult | null {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const step = indentStep(lines);
  const whole: Range = { start: 0, end: lines.length };
  for (const key of keys) {
    const parent = findKey(lines, whole, key, 0);
    if (!parent) continue;
    const res = findKey(lines, parent.block, 'resources', parent.childIndent);
    if (res) {
      editResourcesBlock(lines, res.line, res.block, res.childIndent, edit, step);
    } else {
      const ind = parent.childIndent ?? step;
      lines.splice(parent.block.end, 0, ...renderResources(ind, edit, step));
    }
    let replicas = false;
    if (opts.replicas != null) {
      const fresh = findKey(lines, whole, key, 0)!;
      const rc = findKey(lines, fresh.block, 'replicaCount', fresh.childIndent);
      if (rc) {
        const kv = keyValue(lines[rc.line]!, 'replicaCount')!;
        lines[rc.line] = `${' '.repeat(indentOf(lines[rc.line]!))}replicaCount: ${opts.replicas}${kv.comment}`;
        replicas = true;
      }
    }
    return { text: lines.join(eol), edited: [key], replicas };
  }
  if (!opts.topLevel) return null;
  const res = findKey(lines, whole, 'resources', 0);
  if (!res) return null;
  editResourcesBlock(lines, res.line, res.block, res.childIndent, edit, step);
  let replicas = false;
  if (opts.replicas != null) {
    const rc = findKey(lines, whole, 'replicaCount', 0);
    if (rc) {
      const kv = keyValue(lines[rc.line]!, 'replicaCount')!;
      lines[rc.line] = `replicaCount: ${opts.replicas}${kv.comment}`;
      replicas = true;
    }
  }
  return { text: lines.join(eol), edited: ['resources'], replicas };
}
