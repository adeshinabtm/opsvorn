import { parse as parseYaml } from 'yaml';
import { normalizeLicense } from './licenses';
import { comparatorFor, normalizeName, normalizeVersion } from './versions';
import { parseToml, parseXml, xmlChild, xmlChildren, xmlText, type XmlNode } from './textformats';

// Manifest parsers: SBOMs (CycloneDX JSON/XML, SPDX JSON/tag-value) and the common lockfiles, turned
// into a flat, de-duplicated package list with OSV ecosystem names, purls, licenses and direct/dev flags.

export type ManifestFormat =
  | 'cyclonedx-json'
  | 'cyclonedx-xml'
  | 'spdx-json'
  | 'spdx-tag'
  | 'package-lock'
  | 'pnpm-lock'
  | 'yarn-lock'
  | 'requirements'
  | 'pipfile-lock'
  | 'poetry-lock'
  | 'cargo-lock'
  | 'go-sum'
  | 'go-mod'
  | 'gemfile-lock'
  | 'composer-lock'
  | 'gradle-lock'
  | 'nuget-lock';

export const MANIFEST_FORMATS: Record<ManifestFormat, string> = {
  'cyclonedx-json': 'CycloneDX (JSON)',
  'cyclonedx-xml': 'CycloneDX (XML)',
  'spdx-json': 'SPDX (JSON)',
  'spdx-tag': 'SPDX (tag-value)',
  'package-lock': 'npm package-lock.json',
  'pnpm-lock': 'pnpm-lock.yaml',
  'yarn-lock': 'yarn.lock',
  requirements: 'pip requirements.txt',
  'pipfile-lock': 'Pipfile.lock',
  'poetry-lock': 'poetry.lock',
  'cargo-lock': 'Cargo.lock',
  'go-sum': 'go.sum',
  'go-mod': 'go.mod',
  'gemfile-lock': 'Gemfile.lock',
  'composer-lock': 'composer.lock',
  'gradle-lock': 'gradle.lockfile',
  'nuget-lock': 'NuGet packages.lock.json',
};

export interface ParsedPackage {
  ecosystem: string;
  name: string;
  version: string;
  purl: string;
  license: string;
  direct: boolean;
  dev: boolean;
}

export interface ParsedManifest {
  format: ManifestFormat;
  formatVersion: string;
  /** Name of the described application, when the document states it. */
  name: string | null;
  packages: ParsedPackage[];
  warnings: string[];
}

/** Ecosystems matched against OSV; packages of other types (OS packages, generic) are inventoried only. */
export const OSV_ECOSYSTEMS = new Set(['npm', 'PyPI', 'Go', 'Maven', 'crates.io', 'RubyGems', 'NuGet', 'Packagist', 'Pub', 'Hex']);

export const MAX_PACKAGES = 50_000;

type J = Record<string, unknown>;
const isObj = (x: unknown): x is J => !!x && typeof x === 'object' && !Array.isArray(x);
const asObj = (x: unknown): J => (isObj(x) ? x : {});
const asArr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const asStr = (x: unknown): string => (typeof x === 'string' ? x : typeof x === 'number' ? String(x) : '');

interface RawPkg {
  ecosystem: string;
  name: string;
  version: string;
  purl?: string;
  license?: string;
  direct?: boolean;
  dev?: boolean;
}

interface PartialResult {
  packages: RawPkg[];
  name?: string | null;
  formatVersion?: string;
}

// -------------------------------------------------------------------------------------------- purls

export interface Purl {
  type: string;
  namespace: string;
  name: string;
  version: string;
  qualifiers: Record<string, string>;
}

const dec = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function parsePurl(purl: string): Purl | null {
  const m = /^pkg:\/*([a-zA-Z][a-zA-Z0-9.+-]*)\/(.+)$/.exec(purl.trim());
  if (!m) return null;
  let rest = m[2]!;
  const hash = rest.indexOf('#');
  if (hash >= 0) rest = rest.slice(0, hash);
  const qualifiers: Record<string, string> = {};
  const q = rest.indexOf('?');
  if (q >= 0) {
    for (const pair of rest.slice(q + 1).split('&')) {
      const [k, v] = pair.split('=');
      if (k) qualifiers[k.toLowerCase()] = dec(v ?? '');
    }
    rest = rest.slice(0, q);
  }
  let version = '';
  const at = rest.lastIndexOf('@');
  if (at > 0 && at > rest.lastIndexOf('/')) {
    version = dec(rest.slice(at + 1));
    rest = rest.slice(0, at);
  }
  const segs = rest.split('/').filter(Boolean).map(dec);
  const name = segs.pop();
  if (!name) return null;
  return { type: m[1]!.toLowerCase(), namespace: segs.join('/'), name, version, qualifiers };
}

/** OSV ecosystem and package name of a purl. */
export function purlPackage(p: Purl): { ecosystem: string; name: string } {
  const ns = (sep: string) => (p.namespace ? `${p.namespace}${sep}${p.name}` : p.name);
  switch (p.type) {
    case 'npm':
      return { ecosystem: 'npm', name: ns('/') };
    case 'pypi':
      return { ecosystem: 'PyPI', name: p.name };
    case 'golang':
      return { ecosystem: 'Go', name: ns('/') };
    case 'maven':
      return { ecosystem: 'Maven', name: ns(':') };
    case 'cargo':
      return { ecosystem: 'crates.io', name: p.name };
    case 'gem':
      return { ecosystem: 'RubyGems', name: p.name };
    case 'nuget':
      return { ecosystem: 'NuGet', name: p.name };
    case 'composer':
      return { ecosystem: 'Packagist', name: ns('/') };
    case 'pub':
      return { ecosystem: 'Pub', name: p.name };
    case 'hex':
      return { ecosystem: 'Hex', name: p.name };
    case 'deb':
      return { ecosystem: p.namespace.toLowerCase() === 'ubuntu' ? 'Ubuntu' : 'Debian', name: p.name };
    case 'apk':
      return { ecosystem: 'Alpine', name: p.name };
    case 'rpm':
      return { ecosystem: p.namespace ? p.namespace[0]!.toUpperCase() + p.namespace.slice(1) : 'RPM', name: p.name };
    default:
      return { ecosystem: p.type, name: ns('/') };
  }
}

export function makePurl(ecosystem: string, name: string, version: string): string {
  const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/');
  const v = version ? `@${encodeURIComponent(version)}` : '';
  switch (ecosystem) {
    case 'npm':
      return `pkg:npm/${name.startsWith('@') ? `%40${enc(name.slice(1))}` : enc(name)}${v}`;
    case 'PyPI':
      return `pkg:pypi/${encodeURIComponent(normalizeName('PyPI', name))}${v}`;
    case 'Go':
      return `pkg:golang/${enc(name)}${version ? `@v${encodeURIComponent(version)}` : ''}`;
    case 'Maven': {
      const [g, a] = name.split(':');
      return a ? `pkg:maven/${enc(g!)}/${enc(a)}${v}` : `pkg:maven/${enc(name)}${v}`;
    }
    case 'crates.io':
      return `pkg:cargo/${enc(name)}${v}`;
    case 'RubyGems':
      return `pkg:gem/${enc(name)}${v}`;
    case 'NuGet':
      return `pkg:nuget/${enc(name)}${v}`;
    case 'Packagist':
      return `pkg:composer/${enc(name)}${v}`;
    case 'Pub':
      return `pkg:pub/${enc(name)}${v}`;
    case 'Hex':
      return `pkg:hex/${enc(name)}${v}`;
    default:
      return `pkg:generic/${enc(name)}${v}`;
  }
}

// ------------------------------------------------------------------------------------ graph helpers

/** Direct dependencies from a dependency graph: the roots' children, else nodes nothing depends on. */
function directFromGraph(nodes: string[], edges: Map<string, string[]>, roots: string[]): Set<string> | null {
  const rootEdges = roots.flatMap((r) => edges.get(r) ?? []);
  if (rootEdges.length) return new Set(rootEdges);
  if (!edges.size) return null;
  const targets = new Set([...edges.values()].flat());
  return new Set(nodes.filter((n) => !targets.has(n) && !roots.includes(n)));
}

function splitNameAt(spec: string): [string, string] {
  const at = spec.indexOf('@', 1);
  return at < 0 ? [spec, ''] : [spec.slice(0, at), spec.slice(at + 1)];
}

const nonRegistryVersion = (v: string) => !v || /^(file|link|workspace|portal|git\+|git:|github:|https?:)/.test(v) || v.includes('://');

// ------------------------------------------------------------------------------------------- CycloneDX

function cdxLicense(entries: Array<{ id?: string; name?: string; expression?: string }>): string {
  const expr = entries.find((e) => e.expression)?.expression;
  if (expr) return normalizeLicense(expr);
  return normalizeLicense(entries.map((e) => e.id || e.name || '').filter(Boolean));
}

function pkgFromComponent(c: { name: string; version: string; group?: string; purl?: string; license: string; dev: boolean; type?: string }): RawPkg | null {
  if (c.type === 'file' || c.type === 'operating-system' || c.type === 'device' || c.type === 'data') return null;
  const p = c.purl ? parsePurl(c.purl) : null;
  if (p) {
    const { ecosystem, name } = purlPackage(p);
    return { ecosystem, name, version: p.version || c.version, purl: c.purl, license: c.license, dev: c.dev };
  }
  if (!c.name || !c.version) return null;
  return { ecosystem: 'generic', name: c.group ? `${c.group}/${c.name}` : c.name, version: c.version, license: c.license, dev: c.dev };
}

function parseCycloneDxJson(doc: J, warnings: string[]): PartialResult {
  const meta = asObj(doc.metadata);
  const rootComp = asObj(meta.component);
  const rootRef = asStr(rootComp['bom-ref']);
  const comps: Array<{ ref: string; pkg: RawPkg }> = [];
  const walk = (list: unknown) => {
    for (const raw of asArr(list)) {
      const c = asObj(raw);
      const props = asArr(c.properties).map(asObj);
      const dev = c.scope === 'excluded' || props.some((p) => /:development$|:dev$/.test(asStr(p.name)) && asStr(p.value) === 'true');
      const license = cdxLicense(
        asArr(c.licenses).map((l) => {
          const lo = asObj(l);
          const lic = asObj(lo.license);
          return { id: asStr(lic.id), name: asStr(lic.name), expression: asStr(lo.expression) };
        }),
      );
      const pkg = pkgFromComponent({ name: asStr(c.name), version: asStr(c.version), group: asStr(c.group), purl: asStr(c.purl), license, dev, type: asStr(c.type) });
      if (pkg) comps.push({ ref: asStr(c['bom-ref']) || asStr(c.purl) || `${pkg.name}@${pkg.version}`, pkg });
      walk(c.components);
    }
  };
  walk(doc.components);
  const edges = new Map<string, string[]>();
  for (const d of asArr(doc.dependencies).map(asObj)) {
    const deps = asArr(d.dependsOn).map(asStr).filter(Boolean);
    if (asStr(d.ref) && deps.length) edges.set(asStr(d.ref), deps);
  }
  applyDirect(
    comps,
    directFromGraph(
      comps.map((c) => c.ref),
      edges,
      rootRef ? [rootRef] : [],
    ),
    warnings,
  );
  const name = asStr(rootComp.name) ? `${asStr(rootComp.group) ? `${asStr(rootComp.group)}/` : ''}${asStr(rootComp.name)}` : null;
  return { packages: comps.map((c) => c.pkg), name, formatVersion: asStr(doc.specVersion) };
}

function applyDirect(comps: Array<{ ref: string; pkg: RawPkg }>, direct: Set<string> | null, warnings: string[]) {
  if (!direct) {
    if (comps.length) warnings.push('The document has no dependency graph, so direct and transitive dependencies cannot be told apart.');
    return;
  }
  for (const c of comps) c.pkg.direct = direct.has(c.ref);
}

function parseCycloneDxXml(src: string, warnings: string[]): PartialResult {
  const bom = xmlChild(parseXml(src), 'bom');
  if (!bom) throw new Error('Not a CycloneDX XML document (no <bom> element).');
  const rootComp = xmlChild(xmlChild(bom, 'metadata'), 'component');
  const rootRef = rootComp?.attrs['bom-ref'] ?? '';
  const comps: Array<{ ref: string; pkg: RawPkg }> = [];
  const walk = (list: XmlNode | undefined) => {
    for (const c of xmlChildren(list, 'component')) {
      const lic = xmlChild(c, 'licenses');
      const license = cdxLicense([
        ...xmlChildren(lic, 'license').map((l) => ({ id: xmlText(l, 'id'), name: xmlText(l, 'name') })),
        ...xmlChildren(lic, 'expression').map((e) => ({ expression: e.text.trim() })),
      ]);
      const props = xmlChildren(xmlChild(c, 'properties'), 'property');
      const dev = xmlText(c, 'scope') === 'excluded' || props.some((p) => /:development$|:dev$/.test(p.attrs.name ?? '') && p.text.trim() === 'true');
      const pkg = pkgFromComponent({ name: xmlText(c, 'name'), version: xmlText(c, 'version'), group: xmlText(c, 'group'), purl: xmlText(c, 'purl'), license, dev, type: c.attrs.type });
      if (pkg) comps.push({ ref: c.attrs['bom-ref'] || xmlText(c, 'purl') || `${pkg.name}@${pkg.version}`, pkg });
      walk(xmlChild(c, 'components'));
    }
  };
  walk(xmlChild(bom, 'components'));
  const edges = new Map<string, string[]>();
  for (const d of xmlChildren(xmlChild(bom, 'dependencies'), 'dependency')) {
    const deps = xmlChildren(d, 'dependency')
      .map((x) => x.attrs.ref ?? '')
      .filter(Boolean);
    if (d.attrs.ref && deps.length) edges.set(d.attrs.ref, deps);
  }
  applyDirect(
    comps,
    directFromGraph(
      comps.map((c) => c.ref),
      edges,
      rootRef ? [rootRef] : [],
    ),
    warnings,
  );
  return { packages: comps.map((c) => c.pkg), name: rootComp ? xmlText(rootComp, 'name') || null : null, formatVersion: /cyclonedx\.org\/schema\/bom\/([\d.]+)/.exec(src)?.[1] ?? '' };
}

// ------------------------------------------------------------------------------------------------ SPDX

interface SpdxDoc {
  name: string;
  version: string;
  describes: string[];
  packages: Array<{ id: string; name: string; version: string; license: string; purl: string }>;
  relationships: Array<{ a: string; type: string; b: string }>;
}

function spdxPackages(doc: SpdxDoc, warnings: string[]): PartialResult {
  const roots = new Set(doc.describes);
  for (const r of doc.relationships) if (r.a === 'SPDXRef-DOCUMENT' && r.type === 'DESCRIBES') roots.add(r.b);
  for (const r of doc.relationships) if (r.b === 'SPDXRef-DOCUMENT' && r.type === 'DESCRIBED_BY') roots.add(r.a);
  const edges = new Map<string, string[]>();
  const devIds = new Set<string>();
  const add = (from: string, to: string) => edges.set(from, [...(edges.get(from) ?? []), to]);
  for (const r of doc.relationships) {
    if (r.type === 'DEPENDS_ON') add(r.a, r.b);
    else if (/^(DEPENDENCY_OF|RUNTIME_DEPENDENCY_OF|OPTIONAL_DEPENDENCY_OF|PROVIDED_DEPENDENCY_OF)$/.test(r.type)) add(r.b, r.a);
    else if (/^(DEV_DEPENDENCY_OF|TEST_DEPENDENCY_OF|BUILD_DEPENDENCY_OF)$/.test(r.type)) {
      add(r.b, r.a);
      devIds.add(r.a);
    }
  }
  const comps: Array<{ ref: string; pkg: RawPkg }> = [];
  for (const p of doc.packages) {
    if (roots.has(p.id)) continue;
    const pkg = pkgFromComponent({ name: p.name, version: p.version, purl: p.purl, license: p.license, dev: devIds.has(p.id) });
    if (pkg) comps.push({ ref: p.id, pkg });
  }
  applyDirect(
    comps,
    directFromGraph(
      comps.map((c) => c.ref),
      edges,
      [...roots],
    ),
    warnings,
  );
  const root = doc.packages.find((p) => roots.has(p.id));
  return { packages: comps.map((c) => c.pkg), name: root?.name || doc.name || null, formatVersion: doc.version };
}

function spdxLicense(concluded: string, declared: string): string {
  const pick = (s: string) => (s && !/^(NOASSERTION|NONE)$/i.test(s.trim()) ? s : '');
  return normalizeLicense(pick(concluded) || pick(declared));
}

function parseSpdxJson(doc: J, warnings: string[]): PartialResult {
  return spdxPackages(
    {
      name: asStr(doc.name),
      version: asStr(doc.spdxVersion).replace(/^SPDX-/, ''),
      describes: asArr(doc.documentDescribes).map(asStr),
      packages: asArr(doc.packages).map((raw) => {
        const p = asObj(raw);
        const purl = asArr(p.externalRefs)
          .map(asObj)
          .find((r) => asStr(r.referenceType).toLowerCase() === 'purl');
        return {
          id: asStr(p.SPDXID),
          name: asStr(p.name),
          version: asStr(p.versionInfo),
          license: spdxLicense(asStr(p.licenseConcluded), asStr(p.licenseDeclared)),
          purl: asStr(purl?.referenceLocator),
        };
      }),
      relationships: asArr(doc.relationships).map((raw) => {
        const r = asObj(raw);
        return { a: asStr(r.spdxElementId), type: asStr(r.relationshipType).toUpperCase(), b: asStr(r.relatedSpdxElement) };
      }),
    },
    warnings,
  );
}

function parseSpdxTag(src: string, warnings: string[]): PartialResult {
  const doc: SpdxDoc = { name: '', version: '', describes: [], packages: [], relationships: [] };
  let cur: (SpdxDoc['packages'][number] & { declared: string; concluded: string }) | null = null;
  const flush = () => {
    if (cur) doc.packages.push({ ...cur, license: spdxLicense(cur.concluded, cur.declared) });
    cur = null;
  };
  const text = src.replace(/<text>[\s\S]*?<\/text>/g, '');
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z]+):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, tag, value] = m as unknown as [string, string, string];
    switch (tag) {
      case 'SPDXVersion':
        doc.version = value.replace(/^SPDX-/, '');
        break;
      case 'DocumentName':
        doc.name = value;
        break;
      case 'PackageName':
        flush();
        cur = { id: '', name: value, version: '', license: '', purl: '', declared: '', concluded: '' };
        break;
      case 'SPDXID':
        if (cur) cur.id = value;
        break;
      case 'PackageVersion':
        if (cur) cur.version = value;
        break;
      case 'PackageLicenseConcluded':
        if (cur) cur.concluded = value;
        break;
      case 'PackageLicenseDeclared':
        if (cur) cur.declared = value;
        break;
      case 'ExternalRef': {
        const parts = value.split(/\s+/);
        if (cur && parts[1]?.toLowerCase() === 'purl' && parts[2]) cur.purl = parts[2];
        break;
      }
      case 'Relationship': {
        const [a, type, b] = value.split(/\s+/);
        if (a && type && b) doc.relationships.push({ a, type: type.toUpperCase(), b });
        break;
      }
    }
  }
  flush();
  return spdxPackages(doc, warnings);
}

// ------------------------------------------------------------------------------------------------- npm

function parsePackageLock(doc: J, warnings: string[]): PartialResult {
  const out: RawPkg[] = [];
  const formatVersion = asStr(doc.lockfileVersion);
  const packages = asObj(doc.packages);
  if (Object.keys(packages).length) {
    const root = asObj(packages['']);
    const rootDeps = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((k) => Object.keys(asObj(root[k]))));
    for (const [path, raw] of Object.entries(packages)) {
      if (!path.includes('node_modules/')) continue;
      const p = asObj(raw);
      if (p.link === true) continue;
      const version = asStr(p.version);
      if (nonRegistryVersion(version)) continue;
      const pathName = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
      const name = asStr(p.name) || pathName;
      const topLevel = path === `node_modules/${pathName}`;
      out.push({
        ecosystem: 'npm',
        name,
        version,
        license: normalizeLicense(p.license ?? p.licenses ?? ''),
        direct: topLevel && rootDeps.has(pathName),
        dev: p.dev === true || p.devOptional === true,
      });
    }
    return { packages: out, name: asStr(root.name) || asStr(doc.name) || null, formatVersion };
  }
  // lockfileVersion 1: nested "dependencies" with "requires".
  const required = new Set<string>();
  const walk = (deps: unknown, depth: number) => {
    for (const [name, raw] of Object.entries(asObj(deps))) {
      const p = asObj(raw);
      for (const r of Object.keys(asObj(p.requires))) required.add(r);
      const version = asStr(p.version);
      if (!nonRegistryVersion(version) && !p.bundled) {
        const alias = /^npm:(@?[^@]+)@(.+)$/.exec(version);
        out.push({ ecosystem: 'npm', name: alias ? alias[1]! : name, version: alias ? alias[2]! : version, dev: p.dev === true, direct: depth === 0 });
      }
      walk(p.dependencies, depth + 1);
    }
  };
  walk(doc.dependencies, 0);
  for (const p of out) if (p.direct && required.has(p.name)) p.direct = false;
  if (out.length) warnings.push('package-lock v1 has no root manifest; direct dependencies were inferred from the dependency graph.');
  return { packages: out, name: asStr(doc.name) || null, formatVersion: formatVersion || '1' };
}

function parsePnpmLock(src: string, warnings: string[]): PartialResult {
  const doc = asObj(parseYaml(src, { maxAliasCount: -1 }));
  const lockVersion = asStr(doc.lockfileVersion);
  const major = parseFloat(lockVersion) || 5;
  const v5 = major < 6;
  const v9 = major >= 9;
  const keyName = (key: string): [string, string] => {
    let k = key.replace(/^\//, '');
    if (v5) {
      k = k.replace(/_.*$/, '');
      const slash = k.lastIndexOf('/');
      return [k.slice(0, slash), k.slice(slash + 1)];
    }
    const paren = k.indexOf('(');
    if (paren > 0) k = k.slice(0, paren);
    return splitNameAt(k);
  };
  const depKey = (name: string, ref: string): string => {
    if (v9) return /^@?[^@]+@/.test(ref) && !/^\d/.test(ref) ? ref : `${name}@${ref}`;
    if (ref.startsWith('/')) return ref;
    return v5 ? `/${name}/${ref}` : `/${name}@${ref}`;
  };
  const refOf = (v: unknown) => (isObj(v) ? asStr(v.version) : asStr(v));

  const importers = isObj(doc.importers) ? Object.values(doc.importers).map(asObj) : [doc];
  const prodRoots: string[] = [];
  const directNames = new Set<string>();
  for (const imp of importers) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, v] of Object.entries(asObj(imp[section]))) {
        const ref = refOf(v);
        if (!ref || ref.startsWith('link:') || ref.startsWith('file:')) continue;
        const key = depKey(name, ref);
        directNames.add(key);
        if (section !== 'devDependencies') prodRoots.push(key);
      }
    }
  }
  const packages = asObj(doc.packages);
  const graph = v9 ? asObj(doc.snapshots) : packages;
  const keys = Object.keys(Object.keys(graph).length ? graph : packages);
  const edges = new Map<string, string[]>();
  for (const key of keys) {
    const node = asObj(graph[key]);
    const deps = ['dependencies', 'optionalDependencies'].flatMap((s) => Object.entries(asObj(node[s])).map(([n, v]) => depKey(n, refOf(v))));
    edges.set(key, deps);
  }
  let prodSet: Set<string> | null = null;
  if (v9) {
    prodSet = new Set<string>();
    const queue = [...prodRoots];
    while (queue.length) {
      const k = queue.pop()!;
      if (prodSet.has(k)) continue;
      prodSet.add(k);
      queue.push(...(edges.get(k) ?? []));
    }
  }
  const nameVersion = (key: string) => keyName(key).join('@');
  const directSet = new Set([...directNames].map(nameVersion));
  const prodNames = prodSet ? new Set([...prodSet].map(nameVersion)) : null;
  const out: RawPkg[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const [name, version] = keyName(key);
    const nv = `${name}@${version}`;
    if (!name || nonRegistryVersion(version) || seen.has(nv)) continue;
    seen.add(nv);
    const meta = asObj(packages[key] ?? packages[key.replace(/\(.*$/, '')]);
    out.push({ ecosystem: 'npm', name, version, direct: directSet.has(nv), dev: prodNames ? !prodNames.has(nv) : meta.dev === true });
  }
  if (!directNames.size && out.length) warnings.push('The lockfile lists no importers; direct dependencies are unknown.');
  return { packages: out, formatVersion: lockVersion };
}

function yarnSpecName(spec: string): string {
  const s = spec.trim().replace(/^"|"$/g, '');
  const alias = /^(@?[^@]+)@npm:(@?[^@]+)@/.exec(s);
  if (alias) return alias[2]!;
  return splitNameAt(s)[0];
}

function parseYarnLock(src: string, warnings: string[]): PartialResult {
  if (/^__metadata:/m.test(src)) return parseYarnBerry(src, warnings);
  const entries: Array<{ name: string; version: string; deps: string[] }> = [];
  let cur: { name: string; version: string; deps: string[] } | null = null;
  let inDeps = false;
  for (const line of src.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    if (!line.startsWith(' ')) {
      const specs = line.replace(/:\s*$/, '').split(/,\s*/);
      cur = { name: yarnSpecName(specs[0] ?? ''), version: '', deps: [] };
      entries.push(cur);
      inDeps = false;
      continue;
    }
    if (!cur) continue;
    const v = /^ {2}version:? "?([^"]+)"?\s*$/.exec(line);
    if (v) {
      cur.version = v[1]!;
      continue;
    }
    if (/^ {2}(dependencies|optionalDependencies):\s*$/.test(line)) {
      inDeps = true;
      continue;
    }
    if (/^ {2}\S/.test(line)) {
      inDeps = false;
      continue;
    }
    const d = /^ {4}"?(@?[^"\s]+?)"?:? /.exec(line);
    if (inDeps && d) cur.deps.push(d[1]!);
  }
  const required = new Set(entries.flatMap((e) => e.deps));
  if (entries.length) warnings.push('yarn.lock does not record the root manifest; direct dependencies were inferred from the dependency graph.');
  return { packages: entries.filter((e) => e.version && !nonRegistryVersion(e.version)).map((e) => ({ ecosystem: 'npm', name: e.name, version: e.version, direct: !required.has(e.name) })), formatVersion: '1' };
}

function parseYarnBerry(src: string, warnings: string[]): PartialResult {
  const doc = asObj(parseYaml(src, { maxAliasCount: -1 }));
  const out: RawPkg[] = [];
  const direct = new Set<string>();
  const required = new Set<string>();
  let workspaces = 0;
  for (const [key, raw] of Object.entries(doc)) {
    if (key === '__metadata') continue;
    const e = asObj(raw);
    const resolution = asStr(e.resolution);
    const deps = Object.keys(asObj(e.dependencies));
    if (/@workspace:/.test(resolution)) {
      workspaces++;
      deps.forEach((d) => direct.add(d));
      continue;
    }
    if (e.linkType === 'soft') continue;
    deps.forEach((d) => required.add(d));
    const inner = /@patch:(.+?)#/.exec(resolution);
    const res = inner ? dec(inner[1]!) : resolution;
    const m = /^(@?[^@]+)@npm:(.+)$/.exec(res);
    if (!m) continue;
    out.push({ ecosystem: 'npm', name: m[1]!, version: m[2]! });
  }
  for (const p of out) p.direct = workspaces ? direct.has(p.name) : !required.has(p.name);
  if (!workspaces && out.length) warnings.push('No workspace entry found; direct dependencies were inferred from the dependency graph.');
  return { packages: out, formatVersion: asStr(asObj(doc.__metadata).version) };
}

// ---------------------------------------------------------------------------------------------- Python

function parseRequirements(src: string, warnings: string[]): PartialResult {
  const out: Array<RawPkg & { via: Set<string>; fromFile: boolean }> = [];
  let unpinned = 0;
  let sawVia = false;
  let last: (typeof out)[number] | null = null;
  let inVia = false;
  const logical = src.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  for (const raw of logical) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const c = line.slice(1).trim();
      const via = /^via\b\s*(.*)$/.exec(c);
      if (via) {
        sawVia = true;
        inVia = true;
        if (via[1]) markVia(last, via[1]);
      } else if (inVia && c && raw.startsWith(' ')) markVia(last, c);
      else inVia = false;
      continue;
    }
    inVia = false;
    if (line.startsWith('-')) {
      last = null;
      continue;
    }
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(===?)\s*([^\s;#,]+)/.exec(line);
    if (!m) {
      if (/^[A-Za-z0-9]/.test(line)) unpinned++;
      last = null;
      continue;
    }
    last = { ecosystem: 'PyPI', name: m[1]!, version: m[3]!, via: new Set(), fromFile: false };
    out.push(last);
  }
  function markVia(p: (typeof out)[number] | null, text: string) {
    if (!p) return;
    if (/^-r\b|^-c\b|\.(in|txt)\b|pyproject\.toml|setup\.(py|cfg)/.test(text)) p.fromFile = true;
    else p.via.add(text.split(/\s/)[0]!);
  }
  if (unpinned) warnings.push(`${unpinned} requirement(s) are not pinned with == and were skipped; compile the file (pip-compile, uv pip compile) for a complete inventory.`);
  for (const p of out) p.direct = sawVia ? p.fromFile || p.via.size === 0 : true;
  return { packages: out.map((p) => ({ ecosystem: p.ecosystem, name: p.name, version: p.version, direct: p.direct })) };
}

function parsePipfileLock(doc: J, warnings: string[]): PartialResult {
  const out: RawPkg[] = [];
  for (const [section, dev] of [
    ['default', false],
    ['develop', true],
  ] as const) {
    for (const [name, raw] of Object.entries(asObj(doc[section]))) {
      const version = asStr(asObj(raw).version).replace(/^===?/, '');
      if (version) out.push({ ecosystem: 'PyPI', name, version, dev });
    }
  }
  if (out.length) warnings.push('Pipfile.lock has no dependency graph; direct dependencies cannot be told apart.');
  return { packages: out, formatVersion: asStr(asObj(doc._meta)['pipfile-spec']) };
}

function parsePoetryLock(src: string, warnings: string[]): PartialResult {
  const doc = parseToml(src);
  const pkgs = asArr(doc.package).map(asObj);
  const required = new Set<string>();
  for (const p of pkgs) for (const d of Object.keys(asObj(p.dependencies))) required.add(normalizeName('PyPI', d));
  if (pkgs.length) warnings.push('poetry.lock does not record the root project; direct dependencies were inferred from the dependency graph.');
  return {
    packages: pkgs.map((p) => {
      const groups = asArr(p.groups).map(asStr);
      return {
        ecosystem: 'PyPI',
        name: asStr(p.name),
        version: asStr(p.version),
        direct: !required.has(normalizeName('PyPI', asStr(p.name))),
        dev: asStr(p.category) === 'dev' || (groups.length > 0 && !groups.includes('main')),
      };
    }),
    formatVersion: asStr(asObj(doc.metadata)['lock-version']),
  };
}

// ------------------------------------------------------------------------------------------ Rust, Go

function parseCargoLock(src: string): PartialResult {
  const doc = parseToml(src);
  const pkgs = asArr(doc.package).map(asObj);
  const local = pkgs.filter((p) => !asStr(p.source));
  const direct = new Set(local.flatMap((p) => asArr(p.dependencies).map((d) => asStr(d).split(' ')[0]!)));
  const required = new Set(pkgs.flatMap((p) => asArr(p.dependencies).map((d) => asStr(d).split(' ')[0]!)));
  return {
    packages: pkgs
      .filter((p) => asStr(p.source))
      .map((p) => ({ ecosystem: 'crates.io', name: asStr(p.name), version: asStr(p.version), direct: local.length ? direct.has(asStr(p.name)) : !required.has(asStr(p.name)) })),
    name: local[0] ? asStr(local[0].name) : null,
    formatVersion: asStr(doc.version),
  };
}

function parseGoSum(src: string, warnings: string[]): PartialResult {
  const best = new Map<string, string>();
  const cmp = comparatorFor('Go');
  for (const line of src.split(/\r?\n/)) {
    const [mod, ver] = line.trim().split(/\s+/);
    if (!mod || !ver || ver.endsWith('/go.mod')) continue;
    const v = normalizeVersion('Go', ver);
    const prev = best.get(mod);
    if (!prev || cmp(v, prev) > 0) best.set(mod, v);
  }
  if (best.size) warnings.push('go.sum lists every module version that was considered; upload go.mod (or an SBOM) to tell direct from indirect dependencies.');
  return { packages: [...best].map(([name, version]) => ({ ecosystem: 'Go', name, version })) };
}

function parseGoMod(src: string): PartialResult {
  const out = new Map<string, RawPkg>();
  const replaces = new Map<string, { name: string; version: string } | null>();
  let block: string | null = null;
  let module: string | null = null;
  const handle = (kind: string, rest: string) => {
    const comment = rest.indexOf('//');
    const indirect = comment >= 0 && /\bindirect\b/.test(rest.slice(comment));
    const body = (comment >= 0 ? rest.slice(0, comment) : rest).trim();
    if (kind === 'require') {
      const [name, version] = body.split(/\s+/);
      if (name && version) out.set(name, { ecosystem: 'Go', name, version: normalizeVersion('Go', version), direct: !indirect });
    } else if (kind === 'replace') {
      const [left, right] = body.split('=>').map((s) => s.trim());
      const [from] = (left ?? '').split(/\s+/);
      const [to, toVersion] = (right ?? '').split(/\s+/);
      if (from) replaces.set(from, to && toVersion && !to.startsWith('.') && !to.startsWith('/') ? { name: to, version: normalizeVersion('Go', toVersion) } : null);
    }
  };
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (block) {
      if (line === ')') block = null;
      else handle(block, line);
      continue;
    }
    const m = /^(module|require|replace|exclude|retract|go|toolchain)\s+(.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === 'module') module = m[2]!.trim().replace(/^"|"$/g, '');
    else if (m[2]!.trim() === '(') block = m[1]!;
    else handle(m[1]!, m[2]!);
  }
  for (const [from, to] of replaces) {
    const p = out.get(from);
    if (!p) continue;
    if (!to) out.delete(from);
    else out.set(from, { ...p, name: to.name, version: to.version });
  }
  return { packages: [...out.values()], name: module };
}

// ---------------------------------------------------------------------------------- Ruby, PHP, JVM, .NET

function parseGemfileLock(src: string): PartialResult {
  const out: RawPkg[] = [];
  const direct = new Set<string>();
  let section = '';
  for (const line of src.split(/\r?\n/)) {
    if (/^[A-Z]/.test(line)) {
      section = line.trim();
      continue;
    }
    if ((section === 'GEM' || section === 'GIT' || section === 'PATH') && /^ {4}\S/.test(line)) {
      const m = /^ {4}([^\s(]+) \(([^)]+)\)/.exec(line);
      if (m) {
        const version = m[2]!.replace(/^(\d[^-]*)-(?:x86|x64|arm|aarch|java|universal|mingw|mswin|darwin|linux|i386|i686|jruby|ruby|wasm).*$/, '$1');
        out.push({ ecosystem: 'RubyGems', name: m[1]!, version });
      }
    } else if (section === 'DEPENDENCIES' && /^ {2}\S/.test(line)) {
      direct.add(line.trim().split(/[\s!]/)[0]!);
    }
  }
  for (const p of out) p.direct = direct.has(p.name);
  return { packages: out, formatVersion: /BUNDLED WITH\s+(\S+)/.exec(src)?.[1] ?? '' };
}

function parseComposerLock(doc: J, warnings: string[]): PartialResult {
  const out: RawPkg[] = [];
  const required = new Set<string>();
  for (const [section, dev] of [
    ['packages', false],
    ['packages-dev', true],
  ] as const) {
    for (const raw of asArr(doc[section])) {
      const p = asObj(raw);
      for (const r of Object.keys(asObj(p.require))) required.add(r.toLowerCase());
      const version = asStr(p.version).replace(/^v(?=\d)/, '');
      if (!asStr(p.name) || !version || version.startsWith('dev-')) continue;
      out.push({ ecosystem: 'Packagist', name: asStr(p.name), version, license: normalizeLicense(p.license), dev });
    }
  }
  for (const p of out) p.direct = !required.has(p.name.toLowerCase());
  if (out.length) warnings.push('composer.lock does not record the root composer.json; direct dependencies were inferred from the dependency graph.');
  return { packages: out };
}

function parseGradleLock(src: string, warnings: string[]): PartialResult {
  const out: RawPkg[] = [];
  for (const line of src.split(/\r?\n/)) {
    const m = /^([^#\s:=]+):([^:=\s]+):([^=\s]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    const classpaths = m[4]!.split(',').filter(Boolean);
    out.push({ ecosystem: 'Maven', name: `${m[1]}:${m[2]}`, version: m[3]!, dev: classpaths.length > 0 && classpaths.every((c) => /^test/i.test(c)) });
  }
  if (out.length) warnings.push('gradle.lockfile has no dependency graph; direct dependencies cannot be told apart.');
  return { packages: out };
}

function parseNugetLock(doc: J): PartialResult {
  const out: RawPkg[] = [];
  for (const framework of Object.values(asObj(doc.dependencies))) {
    for (const [name, raw] of Object.entries(asObj(framework))) {
      const p = asObj(raw);
      if (p.type === 'Project' || !asStr(p.resolved)) continue;
      out.push({ ecosystem: 'NuGet', name, version: asStr(p.resolved), direct: p.type === 'Direct' });
    }
  }
  return { packages: out, formatVersion: asStr(doc.version) };
}

// ------------------------------------------------------------------------------------------- detection

const BY_FILENAME: Array<[RegExp, ManifestFormat]> = [
  [/(^|\/)(package-lock|npm-shrinkwrap)\.json$/i, 'package-lock'],
  [/(^|\/)pnpm-lock\.ya?ml$/i, 'pnpm-lock'],
  [/(^|\/)yarn\.lock$/i, 'yarn-lock'],
  [/(^|\/)poetry\.lock$/i, 'poetry-lock'],
  [/(^|\/)pipfile\.lock$/i, 'pipfile-lock'],
  [/(^|\/)cargo\.lock$/i, 'cargo-lock'],
  [/(^|\/)go\.sum$/i, 'go-sum'],
  [/(^|\/)go\.mod$/i, 'go-mod'],
  [/(^|\/)gems\.locked$|(^|\/)gemfile\.lock$/i, 'gemfile-lock'],
  [/(^|\/)composer\.lock$/i, 'composer-lock'],
  [/(^|\/)packages\.lock\.json$/i, 'nuget-lock'],
  [/\.lockfile$/i, 'gradle-lock'],
  [/(^|\/)requirements[^/]*\.txt$|\.req\.txt$/i, 'requirements'],
  [/\.spdx$/i, 'spdx-tag'],
];

/** Detects the manifest format from the file name, then from the content. */
export function detectFormat(content: string, filename?: string | null): ManifestFormat | null {
  if (filename) for (const [re, f] of BY_FILENAME) if (re.test(filename)) return f;
  const s = content.replace(/^\uFEFF/, '').trimStart();
  if (s.startsWith('{')) {
    let doc: J;
    try {
      doc = asObj(JSON.parse(s));
    } catch {
      return null;
    }
    if (doc.bomFormat === 'CycloneDX' || (Array.isArray(doc.components) && doc.specVersion)) return 'cyclonedx-json';
    if (doc.spdxVersion || doc.SPDXID) return 'spdx-json';
    if (doc.lockfileVersion !== undefined && (doc.packages || doc.dependencies)) return 'package-lock';
    if (doc._meta && (doc.default || doc.develop)) return 'pipfile-lock';
    if (Array.isArray(doc.packages) && ('content-hash' in doc || 'packages-dev' in doc)) return 'composer-lock';
    if (isObj(doc.dependencies) && typeof doc.version === 'number') return 'nuget-lock';
    return null;
  }
  if (s.startsWith('<')) return /<bom[\s>]/.test(s) ? 'cyclonedx-xml' : null;
  if (/^SPDXVersion:/m.test(s)) return 'spdx-tag';
  if (/^lockfileVersion:/m.test(s)) return 'pnpm-lock';
  if (/^# yarn lockfile v1/m.test(s) || /^__metadata:/m.test(s)) return 'yarn-lock';
  if (/^\[\[package\]\]/m.test(s)) return /^python-versions\s*=|^\[metadata\][\s\S]*content-hash/m.test(s) ? 'poetry-lock' : 'cargo-lock';
  if (/^GEM\s*$/m.test(s) && /^\s+specs:/m.test(s)) return 'gemfile-lock';
  if (/^module\s+\S+/m.test(s)) return 'go-mod';
  if (/^\S+ v\S+ h1:/m.test(s)) return 'go-sum';
  if (/^[\w.-]+:[\w.-]+:[^=\s]+=/m.test(s)) return 'gradle-lock';
  if (/^[A-Za-z0-9][\w.-]*(\[[^\]]*\])?\s*===?\s*\S/m.test(s)) return 'requirements';
  return null;
}

/** Parses a manifest; throws an Error with a user-facing message when the content is not understood. */
export function parseManifest(content: string, filename?: string | null, format?: ManifestFormat | null): ParsedManifest {
  const src = content.replace(/^\uFEFF/, '');
  const fmt = format ?? detectFormat(src, filename);
  if (!fmt) throw new Error('Unrecognized manifest. Upload a CycloneDX or SPDX SBOM, or a lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock, requirements.txt, Pipfile.lock, poetry.lock, Cargo.lock, go.mod, go.sum, Gemfile.lock, composer.lock, gradle.lockfile, packages.lock.json).');
  const warnings: string[] = [];
  const json = () => {
    try {
      return asObj(JSON.parse(src));
    } catch (err) {
      throw new Error(`Invalid JSON: ${(err as Error).message}`);
    }
  };
  let part: PartialResult;
  try {
    switch (fmt) {
      case 'cyclonedx-json':
        part = parseCycloneDxJson(json(), warnings);
        break;
      case 'cyclonedx-xml':
        part = parseCycloneDxXml(src, warnings);
        break;
      case 'spdx-json':
        part = parseSpdxJson(json(), warnings);
        break;
      case 'spdx-tag':
        part = parseSpdxTag(src, warnings);
        break;
      case 'package-lock':
        part = parsePackageLock(json(), warnings);
        break;
      case 'pnpm-lock':
        part = parsePnpmLock(src, warnings);
        break;
      case 'yarn-lock':
        part = parseYarnLock(src, warnings);
        break;
      case 'requirements':
        part = parseRequirements(src, warnings);
        break;
      case 'pipfile-lock':
        part = parsePipfileLock(json(), warnings);
        break;
      case 'poetry-lock':
        part = parsePoetryLock(src, warnings);
        break;
      case 'cargo-lock':
        part = parseCargoLock(src);
        break;
      case 'go-sum':
        part = parseGoSum(src, warnings);
        break;
      case 'go-mod':
        part = parseGoMod(src);
        break;
      case 'gemfile-lock':
        part = parseGemfileLock(src);
        break;
      case 'composer-lock':
        part = parseComposerLock(json(), warnings);
        break;
      case 'gradle-lock':
        part = parseGradleLock(src, warnings);
        break;
      case 'nuget-lock':
        part = parseNugetLock(json());
        break;
    }
  } catch (err) {
    throw new Error(`Could not parse ${MANIFEST_FORMATS[fmt]}: ${(err as Error).message}`);
  }
  const packages = finalize(part.packages, warnings);
  return { format: fmt, formatVersion: part.formatVersion ?? '', name: part.name ?? null, packages, warnings };
}

function finalize(raw: RawPkg[], warnings: string[]): ParsedPackage[] {
  const byKey = new Map<string, ParsedPackage>();
  let skipped = 0;
  for (const r of raw) {
    const name = normalizeName(r.ecosystem, r.name ?? '');
    const version = normalizeVersion(r.ecosystem, r.version ?? '');
    if (!name || !version || name.length > 300 || version.length > 200) {
      skipped++;
      continue;
    }
    const key = `${r.ecosystem}|${name}|${version}`;
    const prev = byKey.get(key);
    if (prev) {
      prev.direct ||= !!r.direct;
      prev.dev &&= !!r.dev;
      if (!prev.license && r.license) prev.license = r.license;
      continue;
    }
    byKey.set(key, {
      ecosystem: r.ecosystem,
      name,
      version,
      purl: r.purl || makePurl(r.ecosystem, name, version),
      license: r.license ?? '',
      direct: !!r.direct,
      dev: !!r.dev,
    });
    if (byKey.size > MAX_PACKAGES) throw new Error(`more than ${MAX_PACKAGES} packages`);
  }
  if (skipped) warnings.push(`${skipped} component(s) without a name or version were skipped.`);
  return [...byKey.values()].sort((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}
