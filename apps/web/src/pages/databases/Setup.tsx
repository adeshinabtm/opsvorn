import { BookOpen, Cloud, Eye, PlugZap, ShieldCheck } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { dbmSetupSteps, type DbmSetupStep } from '@shared/dbm';
import { CodeBlock, PageHeader, SectionCard } from '../../components/data';
import { Field, Input } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { AddDatabaseButton, DbmNav } from './util';

const ROLE_RE = /^[a-z_][a-z0-9_$]{0,62}$/;

const LANGUAGE_LABEL: Record<DbmSetupStep['language'], string> = {
  sql: 'SQL',
  ini: 'postgresql.conf',
  text: 'Text',
};

export default function Setup() {
  useDocumentTitle('Setup · Database Monitoring');
  const [role, setRole] = useState('opsvorn');
  const valid = ROLE_RE.test(role);
  const steps = dbmSetupSteps(valid ? role : 'opsvorn');

  return (
    <>
      <PageHeader
        icon={<BookOpen />}
        title="Set up PostgreSQL"
        description="Five minutes, no agent. Opsvorn connects with a read-only monitoring role and reads the statistics PostgreSQL already keeps."
        actions={<AddDatabaseButton />}
      />
      <DbmNav />
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <ol className="min-w-0 space-y-4">
          <li>
            <Card className="p-4">
              <Field
                label="Monitoring role"
                htmlFor="dbm-setup-role"
                hint="Used in the snippets below. Lowercase letters, digits and underscores."
                error={valid ? undefined : 'Not a plain PostgreSQL identifier; the snippets use opsvorn.'}
              >
                <Input id="dbm-setup-role" mono value={role} onChange={(e) => setRole(e.target.value.trim())} className="max-w-xs" spellCheck={false} />
              </Field>
            </Card>
          </li>
          {steps.map((s, i) => (
            <Step key={s.title} n={i + 1} title={s.title} optional={s.optional} description={s.description}>
              <CodeBlock code={s.code} label={LANGUAGE_LABEL[s.language]} />
            </Step>
          ))}
          <Step
            n={steps.length + 1}
            title="Add the database to Opsvorn"
            description="Paste a connection string for the monitoring role. Test connection checks each step above and says what is missing before anything is saved. For a database only reachable inside your network, choose a private location under Connect from: its runner connects to the database, so nothing has to be opened to the internet."
          >
            <div className="flex flex-wrap items-center gap-3">
              <AddDatabaseButton size="sm" />
              <CodeBlock code={`postgres://${valid ? role : 'opsvorn'}:PASSWORD@db.example.internal:5432/app?sslmode=require`} className="min-w-0 flex-1" />
            </div>
          </Step>
        </ol>
        <aside className="min-w-0 space-y-4">
          <SectionCard title="What Opsvorn reads" icon={<Eye />}>
            <ul className="space-y-2 text-xs leading-relaxed text-zinc-400">
              <Item label="Every minute">pg_stat_statements: calls, time, rows and I/O for each normalized statement</Item>
              <Item label="Every 10 seconds">pg_stat_activity and pg_blocking_pids(): running sessions, wait events and who blocks whom</Item>
              <Item label="Every 5 minutes">pg_stat_user_tables, pg_stat_user_indexes and the catalogs: missing and unused indexes, bloat and wraparound for recommendations</Item>
              <Item label="On demand">EXPLAIN (FORMAT JSON) for slow statements; plans are fingerprinted to catch regressions</Item>
            </ul>
          </SectionCard>
          <SectionCard title="What it never does" icon={<ShieldCheck />}>
            <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-zinc-400">
              <li>Run EXPLAIN ANALYZE or anything that executes your statements</li>
              <li>Write to your database or change its settings</li>
              <li>Keep query parameters: statement text is normalized, and sampled SQL has literals replaced with ?</li>
              <li>Open more connections than the role’s CONNECTION LIMIT (5 in step 1)</li>
            </ul>
          </SectionCard>
          <SectionCard title="Managed PostgreSQL" icon={<Cloud />}>
            <p className="text-xs leading-relaxed text-zinc-400">
              Set the step 2 settings in a custom DB parameter group on Amazon RDS and Aurora, as database flags on Google Cloud SQL, or as server parameters on Azure Database for PostgreSQL (also allow
              pg_stat_statements in <span className="font-mono text-zinc-300">azure.extensions</span>). Restart if the provider asks. pg_monitor exists on all of them.
            </p>
          </SectionCard>
          <SectionCard title="Already sending traces?" icon={<PlugZap />}>
            <p className="text-xs leading-relaxed text-zinc-400">
              PostgreSQL client spans from OpenTelemetry instrumentation link straight to the matching normalized query, so you can go from a slow request to its query plan in one click.
            </p>
          </SectionCard>
        </aside>
      </div>
    </>
  );
}

function Step({ n, title, optional, description, children }: { n: number; title: string; optional?: boolean; description: string; children: ReactNode }) {
  return (
    <li>
      <Card className="p-4">
        <div className="flex gap-3">
          <span className="tabular flex size-6 shrink-0 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-xs font-semibold text-zinc-300">{n}</span>
          <div className="min-w-0 flex-1 space-y-3">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                {title}
                {optional && <Badge tone="neutral">Optional</Badge>}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-zinc-400">{description}</p>
            </div>
            {children}
          </div>
        </div>
      </Card>
    </li>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li>
      <span className="block text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</span>
      {children}
    </li>
  );
}
