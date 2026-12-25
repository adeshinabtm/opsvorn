import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

/** The packages a set of bundled modules came from, with their licence texts. */
function notices(modules: Iterable<string>) {
  const found = new Map<string, string>();
  for (const id of modules) {
    const file = id.replace(/^\0/, '').split('?')[0]!;
    if (!file.includes(`${path.sep}node_modules${path.sep}`)) continue;
    let dir = path.dirname(file);
    let pkg: { name?: string; version?: string; license?: string } = {};
    // Skip the small package.json files some packages keep in their build folders.
    for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const manifest = path.join(dir, 'package.json');
      if (existsSync(manifest) && (pkg = JSON.parse(readFileSync(manifest, 'utf8'))).version) break;
    }
    const name = `${pkg.name} ${pkg.version}`;
    if (!pkg.name || found.has(name)) continue;
    const texts = readdirSync(dir)
      .filter((f) => /^(licen[cs]e|notice|copying)/i.test(f))
      .map((f) => readFileSync(path.join(dir, f), 'utf8').trim());
    found.set(name, `${name} (${pkg.license ?? 'see below'})\n\n${texts.join('\n\n') || `Released under the ${pkg.license} license.`}`);
  }
  return [...found].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text);
}

const rule = `\n\n${'-'.repeat(80)}\n\n`;

/**
 * Keeps the licence texts of bundled packages with the files we hand out: in third-party-notices.txt, or at the end of
 * a program that is downloaded as one file.
 */
export function thirdPartyNotices({ inline = false } = {}): Plugin {
  return {
    name: 'third-party-notices',
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((file) => file.type === 'chunk');
      const texts = notices(chunks.flatMap((chunk) => chunk.moduleIds));
      if (!texts.length) return;
      const text = ['Opsvorn includes the following open source packages.', ...texts].join(rule);
      if (inline) chunks[0]!.code += `\n/*!\n${text.replaceAll('*/', '* /')}\n*/\n`;
      else this.emitFile({ type: 'asset', fileName: 'third-party-notices.txt', source: `${text}\n` });
    },
  };
}
