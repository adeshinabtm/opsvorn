import { useQuery } from '@tanstack/react-query';
import { Code2, FileCheck2, FolderOpen, KeyRound, RefreshCw, TriangleAlert, Upload } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { CodeBlock, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge, Button } from '../../components/ui';
import { useCan, useHosted } from '../../lib/auth';
import { errorMessage } from '../../lib/api';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import NotFound from '../NotFound';
import { pluginsApi, useInvalidatePlugins, usePlugins } from './api';
import { Callout, PluginsNav } from './parts';
import { InstallSourceDialog, ReviewDialog } from './ReviewDialog';
import type { DevPlugin, PluginReview } from './types';

const ORIGIN = typeof window === 'undefined' ? 'http://localhost:4000' : window.location.origin;

const QUICKSTART = `# Download the plugin tools (they need Node.js 20 or later and nothing else)
mkdir -p ~/opsvorn-plugin-tools && curl -fsSL ${ORIGIN}/install/plugin-tools.tgz | tar -xz -C ~/opsvorn-plugin-tools
alias opsvorn-plugin="node ~/opsvorn-plugin-tools/opsvorn-plugin.mjs"

opsvorn-plugin init my-check --kind check   # or notifier, datasource, panel, action
cd my-check
opsvorn-plugin validate                     # manifest, files and code
opsvorn-plugin keygen --out publisher       # once: publisher.pem (keep it secret) and publisher.pub
opsvorn-plugin pack --key publisher.pem     # local.my-check-0.1.0.vgp, signed

# Add publisher.pub to the trusted keys, then install. Pack and install again after each change.
export OPSVORN_URL=${ORIGIN}
export OPSVORN_API_KEY=vgl_…                # an admin key from Settings → API keys
opsvorn-plugin install local.my-check-0.1.0.vgp`;

const HOST_API = `const { definePlugin } = require('@opsvorn/plugin-sdk');

module.exports = definePlugin({
  checks: {
    'stock-level': async (config, ctx) => {
      const token = await ctx.secrets.get('API_TOKEN');  // names in permissions.secrets
      const res = await ctx.fetch(config.url, {            // hosts in permissions.network
        headers: { authorization: \`Bearer \${token}\` },
      });
      const { items } = await res.json();
      await ctx.kv.set('last-count', items);              // permissions.storage
      await ctx.metrics.write('inventory.items', items);  // permissions.metrics
      ctx.log.info('checked', { status: res.status, items });
      return items > 0
        ? { status: 'up', message: \`\${items} items in stock\` }
        : { status: 'down', message: 'Out of stock' };
    },
  },
});`;

export function DeveloperPage() {
  useDocumentTitle('Plugin developer tools');
  const isAdmin = useCan('admin');
  const hosted = useHosted();
  const installed = usePlugins();
  const [sourceOpen, setSourceOpen] = useState(false);
  const [review, setReview] = useState<PluginReview | null>(null);
  if (!isAdmin) return <NotFound />;
  return (
    <div>
      <PageHeader
        icon={<Code2 />}
        title="Plugins"
        description={
          hosted
            ? 'Write your own checks, notifiers, data sources, panels and workflow actions. Build and sign them on your computer, then install them here.'
            : 'Build plugins against this workspace: load folders from the developer directory without packing or signing, then pack and sign them for production.'
        }
        actions={
          <Button variant="secondary" icon={<Upload />} onClick={() => setSourceOpen(true)}>
            Check a package
          </Button>
        }
      />
      <PluginsNav installed={installed.data?.plugins.length} />
      <div className="grid gap-4 xl:grid-cols-5">
        <div className="flex flex-col gap-4 xl:col-span-3">
          {!hosted && <DevFolders />}
          <SectionCard title="Quick start" icon={<Code2 />} description="Scaffold, validate, pack, sign and install from the command line.">
            <CodeBlock code={QUICKSTART} />
          </SectionCard>
        </div>
        <div className="flex flex-col gap-4 xl:col-span-2">
          <SectionCard title="The host API" icon={<FileCheck2 />} description="Plugin code runs in a worker sandbox. ctx is all it gets, and each part needs a permission in opsvorn-plugin.json.">
            <CodeBlock code={HOST_API} />
            <p className="mt-3 text-xs leading-relaxed text-zinc-500">
              There is no process, file system, child process or raw socket access, and require only resolves the SDK. Calls time out, memory is capped, and a crashing plugin
              restarts with backoff without affecting Opsvorn.
            </p>
          </SectionCard>
          <SectionCard title="Signing" icon={<KeyRound />}>
            <p className="text-xs leading-relaxed text-zinc-400">
              Packages are signed with ed25519. Add your publisher key (the <span className="font-mono">.pub</span> file) to the trusted keys in{' '}
              <Link to="/plugins/settings" className="text-accent-300 hover:underline">
                plugin settings
              </Link>{' '}
              so your packages install as trusted.{!hosted && ' Developer folders skip signing and show as Developer.'}
            </p>
          </SectionCard>
        </div>
      </div>
      <InstallSourceDialog open={sourceOpen} onClose={() => setSourceOpen(false)} onReview={setReview} />
      <ReviewDialog review={review} onClose={() => setReview(null)} />
    </div>
  );
}

function DevFolders() {
  const q = useQuery({ queryKey: ['plugins', 'dev'], queryFn: pluginsApi.dev });
  const invalidate = useInvalidatePlugins();
  const [busy, setBusy] = useState<string | null>(null);
  const load = async (p: DevPlugin) => {
    setBusy(p.folder);
    try {
      const res = await pluginsApi.devLoad(p.folder);
      await invalidate();
      if (res.loadError) toast.error(`${res.plugin.name} ${res.plugin.version} failed to start`, { description: res.loadError, href: `/plugins/${res.plugin.id}/logs` });
      else toast.success(`${res.upgraded ? 'Reloaded' : 'Loaded'} ${res.plugin.name} ${res.plugin.version}`, { href: `/plugins/${res.plugin.id}` });
    } catch (err) {
      toast.error(`Could not load ${p.folder}`, { description: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <SectionCard
      title="Developer folder"
      icon={<FolderOpen />}
      description={q.data?.dir ? <span className="font-mono">{q.data.dir}</span> : 'Plugin folders loaded without a package.'}
      actions={
        q.data?.dir && (
          <Button size="sm" variant="ghost" icon={<RefreshCw />} onClick={() => void q.refetch()} loading={q.isFetching}>
            Rescan
          </Button>
        )
      }
      bodyClassName="p-0"
    >
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data?.dir ? (
        <div className="p-4">
          <Callout tone="info" title="Developer mode is off">
            Start the server with <span className="font-mono text-zinc-200">OPSVORN_PLUGINS_DEV_DIR=/path/to/plugins</span> to load plugin folders from that directory. Each
            load packs the folder, so reload after you change the code. Use it on development servers only: folders are not signed.
          </Callout>
        </div>
      ) : !q.data.plugins.length ? (
        <EmptyState compact icon={<FolderOpen />} title="No plugin folders" description="Create one with opsvorn-plugin init inside the developer directory, then rescan." />
      ) : (
        <Table>
          <THead>
            <TH>Folder</TH>
            <TH>Plugin</TH>
            <TH>Version</TH>
            <TH className="text-right">Action</TH>
          </THead>
          <tbody>
            {q.data.plugins.map((p) => (
              <TR key={p.folder}>
                <TD className="font-mono text-xs text-zinc-200">{p.folder}</TD>
                <TD>
                  {p.error ? (
                    <span className="inline-flex items-center gap-1.5 text-xs text-rose-300">
                      <TriangleAlert className="size-3.5" /> {p.error}
                    </span>
                  ) : p.installed && p.id ? (
                    <Link to={`/plugins/${p.id}`} className="text-zinc-100 hover:text-accent-200">
                      {p.name}
                    </Link>
                  ) : (
                    <span className="text-zinc-300">{p.name}</span>
                  )}
                  {p.id && <div className="font-mono text-[11px] text-zinc-500">{p.id}</div>}
                </TD>
                <TD className="font-mono text-xs">
                  {p.version}
                  {p.installed && (
                    <Badge tone="emerald" className="ml-2">
                      Loaded
                    </Badge>
                  )}
                </TD>
                <TD className="text-right">
                  <Button size="xs" variant={p.installed ? 'ghost' : 'secondary'} icon={<RefreshCw />} disabled={!!p.error} loading={busy === p.folder} onClick={() => void load(p)} data-testid="plugin-dev-load">
                    {p.installed ? 'Reload' : 'Load'}
                  </Button>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}
