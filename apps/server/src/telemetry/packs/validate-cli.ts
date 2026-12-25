// Validates integration packs from the command line.
//
//   pnpm --filter @opsvorn/server exec tsx src/telemetry/packs/validate-cli.ts            # every built-in pack
//   pnpm --filter @opsvorn/server exec tsx src/telemetry/packs/validate-cli.ts my-pack.json
//
// Exits non-zero when any pack has errors. Warnings are printed with --warnings.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BUILTIN_PACKS } from './catalog';
import { builtinPacks } from './registry';
import { validatePack } from './validate';

const args = process.argv.slice(2);
const showWarnings = args.includes('--warnings');
const files = args.filter((a) => !a.startsWith('--'));

const inputs: Array<{ label: string; raw: unknown }> = [];
if (files.length) {
  for (const f of files) {
    try {
      inputs.push({ label: path.basename(f), raw: JSON.parse(readFileSync(f, 'utf8')) });
    } catch (e) {
      console.error(`✗ ${f}: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
  }
} else {
  for (const e of builtinPacks().errors) {
    console.error(`✗ ${e}`);
    process.exitCode = 1;
  }
  for (const raw of BUILTIN_PACKS) inputs.push({ label: String((raw as { id?: string }).id), raw });
}

let failed = 0;
let warned = 0;
for (const { label, raw } of inputs) {
  const res = validatePack(raw);
  if (res.warnings.length) warned++;
  if (res.ok) {
    const c = res.pack?.counts;
    console.log(`✓ ${label}${c ? `  ${c.metrics} metrics, ${c.dashboards} dashboards, ${c.monitors} monitors, ${c.pipelines} pipelines` : ''}${res.warnings.length ? `  (${res.warnings.length} warnings)` : ''}`);
  } else {
    failed++;
    console.log(`✗ ${label}`);
    for (const e of res.errors) console.log(`    error   ${e.path}: ${e.message}`);
  }
  if (showWarnings) for (const w of res.warnings) console.log(`    warning ${w.path}: ${w.message}`);
}
console.log(`\n${inputs.length - failed}/${inputs.length} packs valid${warned ? `, ${warned} with warnings${showWarnings ? '' : ' (--warnings to list)'}` : ''}`);
if (failed) process.exitCode = 1;
