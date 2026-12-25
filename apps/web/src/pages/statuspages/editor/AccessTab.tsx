import { clsx } from 'clsx';
import { CircleAlert, CircleCheck, Clock, Globe, KeyRound, Lock, Network, RefreshCw, ShieldCheck, Users } from 'lucide-react';
import type { ReactNode } from 'react';
import type { DomainStatus, StatusPageAccess } from '@shared/statuspages';
import { CodeBlock, CopyButton, RelativeTime, SectionCard } from '../../../components/data';
import { Field, Input, TagInput } from '../../../components/form';
import { Badge, Button } from '../../../components/ui';
import { useHosted } from '../../../lib/auth';
import { useAction } from '../../../lib/hooks';
import { spApi, type DomainInfo } from '../api';
import type { TabProps } from './draft';

const ACCESS: Array<{ value: StatusPageAccess; title: string; description: string; icon: ReactNode }> = [
  { value: 'public', title: 'Public', description: 'Anyone with the link. Internal components stay hidden from visitors.', icon: <Globe /> },
  { value: 'password', title: 'Password', description: 'Visitors enter a shared password once a week. Good for customers under NDA.', icon: <KeyRound /> },
  { value: 'sso', title: 'Team only', description: 'Only people signed in to Opsvorn (password or SSO). For internal status pages.', icon: <Users /> },
  { value: 'ip', title: 'IP allowlist', description: 'Visitors on your office or VPN networks. They also see internal components.', icon: <Network /> },
];

export const DOMAIN_STATUS: Record<DomainStatus, { label: string; tone: 'neutral' | 'amber' | 'emerald' | 'rose'; icon: ReactNode }> = {
  none: { label: 'Not set', tone: 'neutral', icon: null },
  pending: { label: 'Waiting for DNS', tone: 'amber', icon: <Clock /> },
  verified: { label: 'Verified', tone: 'emerald', icon: <CircleCheck /> },
  failed: { label: 'Check failed', tone: 'rose', icon: <CircleAlert /> },
};

function DnsRecord({ type, name, value }: { type: string; name: string; value: string }) {
  return (
    <tr className="align-top">
      <td className="py-2 pr-3 font-mono text-[11px] font-semibold text-zinc-300">{type}</td>
      <td className="py-2 pr-3">
        <div className="flex items-center gap-1">
          <code className="font-mono text-[11px] break-all text-zinc-200">{name}</code>
          <CopyButton text={name} size="xs" />
        </div>
      </td>
      <td className="py-2">
        <div className="flex items-center gap-1">
          <code className="font-mono text-[11px] break-all text-zinc-200">{value}</code>
          <CopyButton text={value} size="xs" />
        </div>
      </td>
    </tr>
  );
}

function DomainSetup({ info, pageId, matchesDraft, isAdmin }: { info: DomainInfo; pageId: string; matchesDraft: boolean; isAdmin: boolean }) {
  const hosted = useHosted();
  const verify = useAction(() => spApi.verifyDomain(pageId), {
    invalidate: [['status-page', pageId], 'status-pages'],
    success: (d) => (d.status === 'verified' && !d.lostAt ? `${d.domain} is verified` : (d.error ?? 'Not verified yet')),
  });
  const meta = DOMAIN_STATUS[info.status];
  const ask = `${window.location.origin}/api/v1/public/status-domains/allowed`;
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[13px] text-zinc-100">{info.domain}</span>
        <Badge tone={meta.tone} icon={meta.icon}>
          {meta.label}
        </Badge>
        <span className="text-[11px] text-zinc-500">
          {info.verifiedAt ? (
            <>
              verified <RelativeTime value={info.verifiedAt} />
            </>
          ) : info.checkedAt ? (
            <>
              checked <RelativeTime value={info.checkedAt} />
            </>
          ) : (
            'not checked yet'
          )}
        </span>
        <span className="flex-1" />
        {isAdmin && (
          <Button size="xs" icon={<RefreshCw />} loading={verify.isPending} disabled={!matchesDraft} onClick={() => verify.mutate()} title={matchesDraft ? undefined : 'Save first'}>
            Check DNS now
          </Button>
        )}
      </div>
      {info.error && info.status !== 'verified' && <p className="rounded-md bg-rose-500/10 px-3 py-2 text-xs text-rose-300 ring-1 ring-rose-500/20">{info.error}</p>}
      {info.status === 'verified' && info.lostAt && (
        <p role="alert" className="flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-200 ring-1 ring-amber-500/20">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          <span>
            {info.error ?? 'The TXT record is missing.'} The page keeps answering at {info.domain} until it is restored, for at most another{' '}
            {info.revokesAt ? <RelativeTime value={info.revokesAt} className="font-medium" /> : '3 days'}.
          </span>
        </p>
      )}
      <div>
        <p className="mb-2 text-xs text-zinc-400">
          1. Add these records at your DNS provider. The TXT record proves you own the domain, so keep it in place: Opsvorn checks it again every 6 hours, and a domain whose
          record stays missing for 3 days stops answering. The CNAME sends visitors to Opsvorn.
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="text-[10px] tracking-wide text-zinc-500 uppercase">
                <th className="pb-1 font-medium">Type</th>
                <th className="pb-1 font-medium">Name</th>
                <th className="pb-1 font-medium">Value</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              <DnsRecord type="CNAME" name={info.cname.name} value={info.cname.value} />
              <DnsRecord type="TXT" name={info.txt.name} value={info.txt.value} />
            </tbody>
          </table>
        </div>
      </div>
      {hosted ? (
        <p className="text-xs text-zinc-400">
          2. Wait for the check. Opsvorn looks for the records every 5 minutes, then serves the page over HTTPS with a certificate it gets and renews for you.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-zinc-400">
            2. Serve the domain over HTTPS from the proxy in front of Opsvorn. Opsvorn re-checks pending domains every 5 minutes. With Caddy, certificates are issued on demand for
            verified domains only:
          </p>
          <CodeBlock
            label="Caddyfile"
            code={`{\n  on_demand_tls {\n    ask ${ask}\n  }\n}\n\nhttps:// {\n  tls {\n    on_demand\n  }\n  reverse_proxy 127.0.0.1:3000\n}`}
          />
          <details className="text-xs text-zinc-400">
            <summary className="cursor-pointer text-zinc-500 hover:text-zinc-300">nginx instead</summary>
            <div className="mt-2">
              <CodeBlock
                label="nginx"
                code={`server {\n  listen 443 ssl;\n  server_name ${info.domain};\n  ssl_certificate     /etc/letsencrypt/live/${info.domain}/fullchain.pem;\n  ssl_certificate_key /etc/letsencrypt/live/${info.domain}/privkey.pem;\n  location / {\n    proxy_pass http://127.0.0.1:3000;\n    proxy_set_header Host $host;\n    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n    proxy_set_header X-Forwarded-Proto $scheme;\n  }\n}`}
              />
            </div>
          </details>
        </div>
      )}
      <p className="text-[11px] text-zinc-500">
        Once verified, the page answers at https://{info.domain}/ with its feeds, badges, embeds and the /api/v2 JSON API on the same host.
      </p>
    </div>
  );
}

export function AccessTab(props: TabProps) {
  const { draft, update, errors, showErrors, page, isAdmin } = props;
  const hasPassword = Boolean(page?.hasPassword);
  const savedDomain = page?.customDomain ?? '';
  const draftDomain = draft.customDomain.trim().toLowerCase();
  return (
    <fieldset disabled={!isAdmin} className="flex max-w-4xl min-w-0 flex-col gap-5">
      <SectionCard title="Who can see this page" icon={<ShieldCheck />}>
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Access">
            {ACCESS.map((a) => {
              const on = draft.access === a.value;
              return (
                <button
                  key={a.value}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => update({ access: a.value })}
                  className={clsx(
                    'focus-ring flex items-start gap-3 rounded-lg border p-3 text-left transition-colors',
                    on ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700',
                  )}
                >
                  <span className={clsx('mt-0.5 [&_svg]:size-4', on ? 'text-accent-300' : 'text-zinc-500')}>{a.icon}</span>
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium text-zinc-100">{a.title}</span>
                    <span className="mt-0.5 block text-xs text-zinc-500">{a.description}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {draft.access === 'password' && (
            <Field
              label={hasPassword ? 'Change password' : 'Password'}
              required={!hasPassword}
              htmlFor="sp-password"
              error={showErrors || draft.password ? errors.password : undefined}
              hint={hasPassword ? 'Leave empty to keep the current password. Changing it signs out every visitor.' : 'At least 4 characters. Share it with the people who should see the page.'}
            >
              <Input
                id="sp-password"
                type="password"
                autoComplete="new-password"
                className="max-w-sm"
                value={draft.password}
                placeholder={hasPassword ? '•••••••• (unchanged)' : 'Choose a password'}
                leading={<Lock />}
                onChange={(e) => update({ password: e.target.value })}
              />
            </Field>
          )}

          {(draft.access === 'ip' || draft.ipAllowlist.length > 0) && (
            <Field
              label="Allowed networks"
              required={draft.access === 'ip'}
              error={showErrors || draft.ipAllowlist.length ? errors.ipAllowlist : undefined}
              hint={
                draft.access === 'ip'
                  ? 'IPv4 or IPv6 addresses and CIDR ranges, such as 203.0.113.0/24. Signed-in team members can always see the page.'
                  : 'Visitors from these networks see internal components on this public page.'
              }
            >
              <TagInput value={draft.ipAllowlist} onChange={(ipAllowlist) => update({ ipAllowlist })} placeholder="203.0.113.0/24, then Enter" max={200} />
            </Field>
          )}
          {draft.access === 'public' && !draft.published && (
            <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-200 ring-1 ring-amber-500/20">
              This page is unpublished, so only signed-in team members can see it until you publish it on the Page tab.
            </p>
          )}
        </div>
      </SectionCard>

      <SectionCard title="Custom domain" icon={<Globe />} description="Serve the page from your own host name, such as status.example.com.">
        <div className="flex flex-col gap-4">
          <Field
            label="Domain"
            htmlFor="sp-domain"
            error={showErrors || draftDomain ? errors.customDomain : undefined}
            hint={draftDomain && draftDomain !== savedDomain ? 'Save to get the DNS records for this domain.' : 'Leave empty to use only the Opsvorn address.'}
          >
            <Input
              id="sp-domain"
              mono
              className="max-w-sm"
              value={draft.customDomain}
              placeholder="status.example.com"
              onChange={(e) => update({ customDomain: e.target.value.trim() })}
            />
          </Field>
          {page?.domain && savedDomain && <DomainSetup info={page.domain} pageId={page.id} matchesDraft={draftDomain === savedDomain} isAdmin={isAdmin} />}
        </div>
      </SectionCard>
    </fieldset>
  );
}
