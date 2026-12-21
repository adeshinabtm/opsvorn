// Regenerates the unreleased telemetry migration from schema.ts.
//
// Every migration after 0000_init is deleted (SQL, snapshot and journal entry) and drizzle-kit
// generates a single replacement named "telemetry". Use this instead of `pnpm db:generate` while
// the telemetry tables are being built on parallel branches, so merges never stack conflicting
// migrations.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'drizzle');
const journalPath = path.join(dir, 'meta', '_journal.json');
const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));

for (const entry of journal.entries.filter((e) => e.idx > 0)) {
  fs.rmSync(path.join(dir, `${entry.tag}.sql`), { force: true });
  fs.rmSync(path.join(dir, 'meta', `${String(entry.idx).padStart(4, '0')}_snapshot.json`), { force: true });
}
journal.entries = journal.entries.filter((e) => e.idx === 0);
fs.writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);

const res = spawnSync('pnpm', ['exec', 'drizzle-kit', 'generate', '--name', 'telemetry'], { cwd: root, stdio: 'inherit' });
process.exit(res.status ?? 1);
