import clsx from 'clsx';
import { KeyRound, Lock, Plug, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { Role } from '@shared/types';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SegmentedControl, Select } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { api } from '../../lib/api';
import { ROLES, hasRole, useCan, useUser } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { useAiSettings, useAiStatus, useAiTools } from './api';
import { AssistantNav } from './util';

type Client = 'vscode' | 'claude' | 'claude-code' | 'cursor' | 'curl';

const CLIENTS: Array<{ value: Client; label: string; file: string }> = [
  { value: 'vscode', label: 'VS Code', file: '.vscode/mcp.json' },
  { value: 'claude-code', label: 'Claude Code', file: 'Terminal' },
  { value: 'claude', label: 'Claude Desktop', file: 'claude_desktop_config.json' },
  { value: 'cursor', label: 'Cursor', file: '~/.cursor/mcp.json' },
  { value: 'curl', label: 'curl', file: 'Terminal' },
];

function snippet(client: Client, url: string, token: string): string {
  const auth = `Bearer ${token}`;
  switch (client) {
    case 'vscode':
      return JSON.stringify({ servers: { opsvorn: { type: 'http', url, headers: { Authorization: auth } } } }, null, 2);
    case 'claude-code':
      return `claude mcp add --transport http opsvorn ${url} \\\n  --header "Authorization: ${auth}"`;
    case 'claude':
      return JSON.stringify(
        { mcpServers: { opsvorn: { command: 'npx', args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${OPSVORN_AUTH}'], env: { OPSVORN_AUTH: auth } } } },
        null,
        2,
      );
    case 'cursor':
      return JSON.stringify({ mcpServers: { opsvorn: { url, headers: { Authorization: auth } } } }, null, 2);
    case 'curl':
      return [
        `curl -s ${url} \\`,
        `  -H 'Authorization: ${auth}' \\`,
        `  -H 'Content-Type: application/json' \\`,
        `  -H 'Accept: application/json, text/event-stream' \\`,
        `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
      ].join('\n');
  }
}

export function McpPage() {
  useDocumentTitle('MCP server · Assistant');
  const status = useAiStatus();
  const tools = useAiTools();
  const admin = useCan('admin');
  const settings = useAiSettings(admin);
  const [client, setClient] = useState<Client>('vscode');
  const [token, setToken] = useState<string | null>(null);
  const url = status.data?.mcpUrl ?? `${window.location.origin}/mcp`;
  const enabled = status.data?.mcpEnabled !== false;
  const current = CLIENTS.find((c) => c.value === client)!;
  return (
    <div>
      <PageHeader
        icon={<Plug />}
        title="MCP server"
        description="Use Opsvorn's alerts, incidents, logs, traces, metrics and on-call data from any Model Context Protocol client: VS Code, Claude, Cursor or your own agents."
        className="mb-4"
      />
      <AssistantNav />
      {status.isLoading ? (
        <LoadingState />
      ) : status.error ? (
        <ErrorState error={status.error} onRetry={() => void status.refetch()} />
      ) : (
        <div className="flex flex-col gap-4">
          {!enabled && (
            <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2 text-[12.5px] text-amber-200">
              <TriangleAlert className="size-4 shrink-0" />
              The MCP server is turned off, so clients get 403 errors.
              {admin ? (
                <Link to="/assistant/settings" className="ml-auto font-medium text-amber-100 underline-offset-2 hover:underline">
                  Turn it on in settings
                </Link>
              ) : (
                <span className="ml-auto text-amber-300/80">Ask an admin to turn it on.</span>
              )}
            </div>
          )}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <SectionCard title="Connect a client" icon={<Plug />} description="Streamable HTTP transport, stateless, authenticated with an API key.">
              <div className="flex flex-col gap-4">
                <Field label="Server URL">
                  <CopyField value={url} />
                </Field>
                <div>
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <SegmentedControl<Client> size="sm" value={client} onChange={setClient} options={CLIENTS.map((c) => ({ value: c.value, label: c.label }))} />
                    <span className="ml-auto font-mono text-[11px] text-zinc-600">{current.file}</span>
                  </div>
                  <CodeBlock code={snippet(client, url, token ?? 'vgl_YOUR_API_KEY')} />
                  {!token && <p className="mt-2 text-[12px] text-zinc-500">Replace vgl_YOUR_API_KEY with an API key, or create one on the right and it is filled in for you.</p>}
                </div>
              </div>
            </SectionCard>
            <div className="flex flex-col gap-4">
              <KeyCard token={token} onToken={setToken} />
              <SectionCard title="What clients can do" icon={<ShieldCheck />}>
                <ul className="flex flex-col gap-2 text-[12.5px] leading-relaxed text-zinc-400">
                  <li>Every call runs as the API key's user, with that key's role. Clients see only the tools the role allows.</li>
                  <li>
                    Read tools search logs, traces and metrics, and read alerts, incidents, monitors, SLOs and on-call. Results include links back to the exact view.
                  </li>
                  <li>
                    Write tools (acknowledge alerts, create monitors, add notes){' '}
                    {settings.data ? (
                      settings.data.settings.mcpWrites ? (
                        <span className="text-zinc-200">are allowed for MCP clients</span>
                      ) : (
                        <span className="text-zinc-200">are turned off for MCP clients</span>
                      )
                    ) : (
                      'are available only if an admin allows them'
                    )}
                    ; most clients ask you before calling one.
                  </li>
                  <li>Calls are rate limited, recorded in the audit log and counted in Usage.</li>
                </ul>
              </SectionCard>
            </div>
          </div>
          <SectionCard title="Tools" description="Exposed over MCP and used by the assistant in chat" bodyClassName="p-0">
            {tools.isLoading ? (
              <LoadingState />
            ) : tools.error ? (
              <ErrorState error={tools.error} />
            ) : !tools.data?.tools.length ? (
              <EmptyState compact title="No tools" />
            ) : (
              <Table>
                <THead>
                  <TH>Tool</TH>
                  <TH>What it does</TH>
                  <TH>Kind</TH>
                  <TH>Needs</TH>
                </THead>
                <tbody>
                  {tools.data.tools.map((t) => (
                    <TR key={t.name}>
                      <TD className="align-top whitespace-nowrap">
                        <div className="font-mono text-[12px] text-zinc-200">{t.name}</div>
                        <div className="text-[11.5px] text-zinc-500">{t.title}</div>
                      </TD>
                      <TD className="max-w-xl align-top text-[12.5px] text-zinc-400">{t.description}</TD>
                      <TD className="align-top">
                        <Badge tone={t.kind === 'write' ? 'amber' : 'neutral'}>{t.kind === 'write' ? 'Write' : 'Read'}</Badge>
                      </TD>
                      <TD className="align-top whitespace-nowrap">
                        <span className={clsx('inline-flex items-center gap-1 text-[12px] capitalize', t.available === false ? 'text-zinc-600' : 'text-zinc-400')}>
                          {t.available === false && <Lock className="size-3" />}
                          {t.role}
                        </span>
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </SectionCard>
        </div>
      )}
    </div>
  );
}

function KeyCard({ token, onToken }: { token: string | null; onToken: (t: string) => void }) {
  const user = useUser();
  const roles = useMemo(() => ROLES.filter((r) => r !== 'owner' && hasRole(user, r)), [user]);
  const [name, setName] = useState('MCP client');
  const [role, setRole] = useState<Role>(hasRole(user, 'responder') ? 'responder' : 'viewer');
  const create = useAction(() => api.createApiKey({ name: name.trim(), role }), {
    invalidate: ['api-keys'],
    success: 'API key created',
    onSuccess: (r) => onToken(r.token),
  });
  return (
    <SectionCard title="API key" icon={<KeyRound />} description="Keys belong to you and can be revoked in your profile.">
      {token ? (
        <div className="flex flex-col gap-2">
          <CopyField value={token} />
          <p className="text-[12px] text-amber-300/90">Copy it now: it is shown once. The snippet on the left already uses it.</p>
          <Link to="/profile?tab=api-keys" className="text-[12px] text-zinc-500 hover:text-zinc-300">
            Manage API keys →
          </Link>
        </div>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <div className="grid grid-cols-[1fr_8.5rem] gap-2">
            <Field label="Name">
              <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Role">
              <Select value={role} onChange={(e) => setRole(e.target.value as Role)} options={roles.map((r) => ({ value: r, label: r[0]!.toUpperCase() + r.slice(1) }))} />
            </Field>
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" variant="primary" icon={<KeyRound />} loading={create.isPending} disabled={!name.trim()}>
              Create key
            </Button>
            <Link to="/profile?tab=api-keys" className="text-[12px] text-zinc-500 hover:text-zinc-300">
              Existing keys
            </Link>
          </div>
        </form>
      )}
    </SectionCard>
  );
}
