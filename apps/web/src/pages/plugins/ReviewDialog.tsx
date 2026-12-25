import { clsx } from 'clsx';
import { ArrowRight, CircleCheck, ExternalLink, FileUp, Link as LinkIcon, PlugZap, ShieldCheck, TriangleAlert, Upload } from 'lucide-react';
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { Checkbox, Field, Input, SegmentedControl, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import { toast } from '../../lib/toast';
import { pluginsApi, useInvalidatePlugins } from './api';
import { Callout, ContributionList, PermissionList, PluginIcon, SignatureBadge, sourceText } from './parts';
import type { InstallResult, PluginReview } from './types';

function Section({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

const UPGRADE_LABEL = { major: 'Major upgrade', minor: 'Minor upgrade', patch: 'Patch', none: 'Reinstall', downgrade: 'Downgrade' } as const;

/** The capability review shown before every install or upgrade: what the plugin adds, what it may do and who signed it. */
export function ReviewDialog({ review, onClose, onInstalled }: { review: PluginReview | null; onClose: () => void; onInstalled?: (r: InstallResult) => void }) {
  const navigate = useNavigate();
  const invalidate = useInvalidatePlugins();
  const [trust, setTrust] = useState(false);
  const [enable, setEnable] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastToken, setLastToken] = useState<string | null>(null);
  if (review && review.token !== lastToken) {
    setLastToken(review.token);
    setTrust(false);
    setEnable(review.installed ? review.installed.enabled : true);
    setError(null);
  }
  if (!review) return null;
  const m = review.manifest;
  const added = review.upgrade?.addedPermissions ?? [];
  const blocked = !review.canInstall || (review.needsTrust && !trust);

  const install = async () => {
    setPending(true);
    setError(null);
    try {
      const res = await pluginsApi.install({ token: review.token, permissions: review.requested, trustKey: review.needsTrust ? trust : undefined, enable });
      await invalidate();
      if (res.loadError) toast.error(`${res.plugin.name} was installed but failed to start`, { description: res.loadError });
      else toast.success(res.upgraded ? `Upgraded ${res.plugin.name} from ${res.from} to ${res.plugin.version}` : `Installed ${res.plugin.name} ${res.plugin.version}`);
      onClose();
      if (onInstalled) onInstalled(res);
      else navigate(`/plugins/${res.plugin.id}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const verb = review.upgrade ? (review.upgrade.kind === 'downgrade' ? 'Downgrade' : review.upgrade.kind === 'none' ? 'Reinstall' : 'Upgrade') : 'Install';
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<PlugZap />}
      title={`${verb} ${m.name}`}
      description="Review what this plugin adds and what it is allowed to do. It runs in a sandbox and can only use the permissions you approve here."
      footer={
        <>
          {review.canInstall && <span className="mr-auto text-[11px] text-zinc-500">You approve every permission listed above.</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void install()} loading={pending} disabled={blocked} icon={<ShieldCheck />} data-testid="plugin-install-confirm">
            {review.permissions.length ? `Approve and ${verb.toLowerCase()}` : verb}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5" data-testid="plugin-review">
        <div className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-950/40 p-3.5">
          <PluginIcon icon={m.icon} name={m.name} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[15px] font-semibold text-zinc-50">{m.name}</span>
              {review.upgrade ? (
                <span className="flex items-center gap-1 font-mono text-xs text-zinc-400">
                  {review.upgrade.from}
                  <ArrowRight className="size-3" />
                  <span className="text-zinc-100">{review.upgrade.to}</span>
                </span>
              ) : (
                <span className="font-mono text-xs text-zinc-400">{m.version}</span>
              )}
              {review.upgrade && (
                <Badge tone={review.upgrade.kind === 'major' || review.upgrade.kind === 'downgrade' ? 'amber' : 'sky'}>{UPGRADE_LABEL[review.upgrade.kind]}</Badge>
              )}
              <SignatureBadge signature={review.signature} />
            </div>
            <p className="mt-1 text-[13px] leading-snug text-zinc-400">{m.description}</p>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-500">
              <span className="font-mono">{m.id}</span>
              {m.author && <span>by {m.author}</span>}
              {m.license && <span>{m.license}</span>}
              <span>{formatBytes(review.size)}</span>
              <span>{sourceText(review.source)}</span>
              <span title={review.sha256} className="font-mono">
                sha256 {review.sha256.slice(0, 12)}…
              </span>
              <span>Needs Opsvorn {m.opsvorn}</span>
              {m.homepage && (
                <a href={m.homepage} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent-300 hover:underline">
                  Homepage <ExternalLink className="size-3" />
                </a>
              )}
            </div>
          </div>
        </div>

        {review.blockers.map((b) => (
          <Callout key={b} tone="error" title="Can't install" testId="plugin-review-blocker">
            {b}
          </Callout>
        ))}
        {review.warnings.map((w) => (
          <Callout key={w} tone="warn">
            {w}
          </Callout>
        ))}
        {added.length > 0 && (
          <Callout tone="warn" title={`This version asks for ${added.length} new permission${added.length === 1 ? '' : 's'}`}>
            They are marked New below. Installing approves them.
          </Callout>
        )}

        <Section title={`It will be able to (${review.permissions.length})`}>
          <PermissionList lines={review.permissions} highlight={added} />
        </Section>

        <Section title={`It adds (${review.contributions.length})`}>
          <ContributionList lines={review.contributions} />
        </Section>

        {review.packs.length > 0 && (
          <Section title="Packs">
            <ul className="flex flex-col gap-1.5">
              {review.packs.map((p) => (
                <li key={p.id} className="rounded-lg border border-zinc-800/80 bg-zinc-950/30 px-2.5 py-2 text-[13px]">
                  <div className="flex items-center gap-2">
                    {p.ok ? <CircleCheck className="size-3.5 text-emerald-400" /> : <TriangleAlert className="size-3.5 text-rose-400" />}
                    <span className="text-zinc-100">{p.name}</span>
                    <span className="font-mono text-[11px] text-zinc-500">{p.version}</span>
                  </div>
                  {[...p.errors, ...p.warnings].map((e) => (
                    <p key={e} className={clsx('mt-1 text-xs', p.errors.includes(e) ? 'text-rose-300' : 'text-amber-300/90')}>
                      {e}
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          </Section>
        )}

        {(review.needsTrust || !review.installed) && review.canInstall && (
          <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/30 px-3 py-3">
            {review.needsTrust && (
              <Checkbox
                checked={trust}
                onChange={setTrust}
                label={
                  <span className="text-[13px]">
                    Trust the publisher key <span className="font-mono text-xs text-zinc-300">{review.signature.keyId}</span> of {m.author || m.id}. Future packages signed with it install
                    without this step.
                  </span>
                }
              />
            )}
            {!review.installed && <Toggle size="sm" checked={enable} onChange={setEnable} label="Enable after install" description="Turn off to review its settings before it runs." />}
          </div>
        )}

        {error && (
          <Callout tone="error" title="Install failed" testId="plugin-install-error">
            {error}
          </Callout>
        )}
      </div>
    </Modal>
  );
}

/** Install from an uploaded .vgp file or a URL: fetches and checks the package, then hands the review on. */
export function InstallSourceDialog({ open, onClose, onReview }: { open: boolean; onClose: () => void; onReview: (r: PluginReview) => void }) {
  const [mode, setMode] = useState<'file' | 'url'>('file');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setError(null);
    if (mode === 'url' && !/^https?:\/\/.+/i.test(url.trim())) return setError('Enter an http(s) URL to a .vgp package');
    if (mode === 'file' && !file) return setError('Choose a .vgp package');
    setPending(true);
    try {
      const review = mode === 'url' ? await pluginsApi.reviewUrl(url.trim()) : await pluginsApi.reviewFile(file!);
      onReview(review);
      setFile(null);
      setUrl('');
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<Upload />}
      title="Install a plugin"
      description="Upload a signed .vgp package or give its URL. You review its permissions before anything is installed."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} loading={pending} data-testid="plugin-source-review">
            Review package
          </Button>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <SegmentedControl
          value={mode}
          onChange={(v) => {
            setMode(v);
            setError(null);
          }}
          options={[
            { value: 'file', label: 'Upload file', icon: <FileUp /> },
            { value: 'url', label: 'From URL', icon: <LinkIcon /> },
          ]}
        />
        {mode === 'file' ? (
          <Field label="Package" hint="A .vgp file built with opsvorn-plugin pack, up to 10 MB.">
            <button
              type="button"
              onClick={() => input.current?.click()}
              className="flex cursor-pointer flex-col items-center gap-1.5 rounded-lg border border-dashed border-zinc-700 bg-zinc-950/40 px-4 py-6 text-center transition-colors hover:border-zinc-500"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files[0];
                if (f) setFile(f);
              }}
            >
              <FileUp className="size-5 text-zinc-500" />
              <span className="text-[13px] text-zinc-200">{file ? file.name : 'Choose or drop a .vgp file'}</span>
              {file && <span className="text-[11px] text-zinc-500">{formatBytes(file.size)}</span>}
            </button>
            <input
              ref={input}
              type="file"
              accept=".vgp,application/gzip,application/octet-stream"
              className="hidden"
              data-testid="plugin-file-input"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </Field>
        ) : (
          <Field label="Package URL" hint="Opsvorn downloads it from the server; private addresses are refused unless allowed in plugin settings.">
            <Input mono value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://plugins.example.com/acme.json-check-1.2.0.vgp" data-autofocus />
          </Field>
        )}
        {error && (
          <Callout tone="error" testId="plugin-source-error">
            {error}
          </Callout>
        )}
      </form>
    </Modal>
  );
}
