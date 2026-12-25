// Add / import / edit dialogs for certificate endpoints and domains.
import {
  CERT_ENDPOINT_KIND_LABELS,
  CERT_ENDPOINT_KINDS,
  formatHostPort,
  isStartTlsKind,
  normalizeDomain,
  parseImportText,
  STARTTLS_DEFAULT_PORTS,
  type CertDomain,
  type CertEndpoint,
  type CertEndpointKind,
  type CertImportResult,
} from '@shared/certs';
import { CircleCheck, FileUp, Globe, Plus, ShieldCheck, Upload } from 'lucide-react';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, NumberInput, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { LocationField } from '../../components/location';
import { Modal } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useServices } from '../../lib/hooks';
import { pluralize } from '../../lib/format';
import { useAddDomain, useCertSettings, useCreateEndpoint, useImportEndpoints, useUpdateDomain, useUpdateEndpoint } from './api';

const KIND_OPTIONS = CERT_ENDPOINT_KINDS.map((k) => ({ value: k, label: k === 'tls' ? 'TLS only (SMTPS, IMAPS, LDAPS…)' : CERT_ENDPOINT_KIND_LABELS[k] }));

/** How the scanner reaches an endpoint of this kind. */
export function kindDescription(kind: CertEndpointKind): string {
  if (kind === 'https') return 'HTTPS (also checks HSTS)';
  if (kind === 'tls') return 'plain TLS (handshake only)';
  return `${CERT_ENDPOINT_KIND_LABELS[kind]}: a plain-text connection upgraded to TLS, as mail, directory and database clients do`;
}

export function useServiceOptions(emptyLabel: string) {
  const services = useServices();
  return useMemo(() => [{ value: '', label: emptyLabel }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))], [services.data, emptyLabel]);
}

/** Service choices for an endpoint or domain; the empty choice names the default service it falls back to. */
function useOwnerOptions() {
  const settings = useCertSettings();
  const services = useServices();
  const fallbackId = settings.data?.defaultServiceId;
  const fallback = fallbackId ? services.data?.find((s) => s.id === fallbackId)?.name : undefined;
  return useServiceOptions(!settings.data ? 'Default service' : fallbackId ? `Default service${fallback ? ` (${fallback})` : ''}` : 'No service (nobody is paged)');
}

// --------------------------------------------------------------------------------- add endpoint

export function AddEndpointModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const serviceOptions = useOwnerOptions();
  const [host, setHost] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [port, setPort] = useState<number | null>(null);
  const [servername, setServername] = useState('');
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<CertEndpointKind | ''>('');
  const [serviceId, setServiceId] = useState('');
  const [locationId, setLocationId] = useState<string | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [scanNow, setScanNow] = useState(true);
  const [touched, setTouched] = useState(false);

  const reset = () => {
    setHost('');
    setAdvanced(false);
    setPort(null);
    setServername('');
    setAddress('');
    setLabel('');
    setKind('');
    setServiceId('');
    setLocationId(null);
    setTags([]);
    setScanNow(true);
    setTouched(false);
  };
  const close = () => {
    reset();
    onClose();
  };
  const create = useCreateEndpoint((d) => {
    close();
    navigate(`/certificates/${d.endpoint.id}`);
  });

  const parsed = useMemo(() => (host.trim() ? parseImportText(host.trim()) : null), [host]);
  const target = parsed?.entries.length === 1 ? parsed.entries[0]! : null;
  const hostError = !host.trim() ? 'Enter a hostname, host:port or https:// URL' : !target ? (parsed?.errors[0]?.error ?? 'Enter one endpoint') : null;
  const effectivePort = port ?? target?.port ?? 443;
  const effectiveKind = kind || target?.kind || 'https';

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (hostError) return;
    create.mutate({
      host: host.trim(),
      ...(port !== null ? { port } : {}),
      ...(servername.trim() ? { servername: servername.trim() } : {}),
      ...(address.trim() ? { address: address.trim() } : {}),
      ...(label.trim() ? { label: label.trim() } : {}),
      ...(kind ? { kind } : {}),
      ...(tags.length ? { tags } : {}),
      serviceId: serviceId || null,
      locationId,
      scanNow,
    });
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title="Add endpoint"
      description="Opsvorn connects to the endpoint, grades its TLS setup and watches the certificate until it expires."
      icon={<ShieldCheck />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="cert-add-endpoint" loading={create.isPending} icon={<Plus />}>
            {scanNow ? 'Add and scan' : 'Add endpoint'}
          </Button>
        </>
      }
    >
      <form id="cert-add-endpoint" onSubmit={submit} className="flex flex-col gap-4">
        <Field
          label="Endpoint"
          required
          error={touched ? hostError : null}
          hint={
            target ? (
              <span>
                Scans <span className="font-mono text-zinc-300">{formatHostPort(target.host, effectivePort)}</span> over {kindDescription(effectiveKind)}.
              </span>
            ) : (
              'A hostname, host:port or URL: https://, smtp://, imaps://, ldap://, postgres://… (STARTTLS ports such as 587, 389 or 5432 upgrade automatically). Use the advanced options for a specific IP.'
            )
          }
        >
          <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="shop.example.com" mono autoComplete="off" spellCheck={false} />
        </Field>
        <FormGrid>
          <Field label="Label" hint="Optional display name.">
            <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Storefront" />
          </Field>
          <Field label="Service" hint="Paged when this certificate needs attention.">
            <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} options={serviceOptions} />
          </Field>
          <LocationField value={locationId} onChange={setLocationId} />
          <Field label="Tags">
            <TagInput value={tags} onChange={setTags} placeholder="Add tag…" />
          </Field>
        </FormGrid>
        {advanced ? (
          <div className="flex flex-col gap-4 rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
            <FormGrid>
              <Field label="Port" hint="Defaults to the URL's port or 443.">
                <NumberInput value={port} onChange={setPort} min={1} max={65535} placeholder={String(target?.port ?? 443)} />
              </Field>
              <Field label="Protocol" hint={isStartTlsKind(effectiveKind) ? 'Upgrades a plain-text session with STARTTLS before the handshake.' : undefined}>
                <Select
                  value={effectiveKind}
                  onChange={(e) => {
                    const next = e.target.value as CertEndpointKind;
                    const wellKnown = (k: CertEndpointKind) => (isStartTlsKind(k) ? STARTTLS_DEFAULT_PORTS[k] : null);
                    // Follow the protocol's well-known port unless the endpoint or the port field names one.
                    if (port === null ? (target?.port ?? 443) === 443 : port === wellKnown(effectiveKind)) setPort(wellKnown(next));
                    setKind(next);
                  }}
                  options={KIND_OPTIONS}
                />
              </Field>
              <Field label="SNI name" hint="Server name sent in the handshake, when it differs from the host.">
                <Input value={servername} onChange={(e) => setServername(e.target.value)} placeholder={target?.host ?? 'www.example.com'} mono spellCheck={false} />
              </Field>
              <Field label="Connect to" hint="IP or host, optionally with :port, to connect to instead of resolving the hostname (one node behind a load balancer, a port-forward).">
                <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="10.0.4.12" mono spellCheck={false} />
              </Field>
            </FormGrid>
          </div>
        ) : (
          <button type="button" onClick={() => setAdvanced(true)} className="w-fit cursor-pointer text-xs text-accent-300 hover:text-accent-200">
            Port, protocol, SNI and connect address…
          </button>
        )}
        <Checkbox checked={scanNow} onChange={setScanNow} label="Scan right away (takes a few seconds)" />
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------- import

const IMPORT_PLACEHOLDER = `# One endpoint per line
shop.example.com
api.example.com:8443
https://status.example.com
smtp.example.com:465
# CSV works too: host,port,servername,label
10.0.4.12,443,intranet.example.com,Intranet`;

export function ImportModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const serviceOptions = useOwnerOptions();
  const [text, setText] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [locationId, setLocationId] = useState<string | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [result, setResult] = useState<CertImportResult | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const run = useImportEndpoints(setResult);
  const preview = useMemo(() => (text.trim() ? parseImportText(text) : null), [text]);

  const close = () => {
    setText('');
    setServiceId('');
    setLocationId(null);
    setTags([]);
    setResult(null);
    onClose();
  };

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    const content = await f.text();
    // CSV exports from this page start with a header row; skip it.
    setText(content.replace(/^host,port[^\n]*\n/i, ''));
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title="Import endpoints"
      description="Paste hostnames, URLs or CSV rows. Endpoints already in the inventory are left alone."
      icon={<Upload />}
      size="lg"
      footer={
        result ? (
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={<Upload />}
              loading={run.isPending}
              disabled={!preview?.entries.length}
              onClick={() => run.mutate({ text, serviceId: serviceId || null, locationId, ...(tags.length ? { tags } : {}) })}
            >
              {preview?.entries.length ? `Import ${pluralize(preview.entries.length, 'endpoint')}` : 'Import'}
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-3 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] p-4">
            <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-300" />
            <div className="text-[13px] text-zinc-200">
              Added <span className="tabular font-semibold">{result.created}</span> {result.created === 1 ? 'endpoint' : 'endpoints'}
              {result.existing > 0 && (
                <>
                  ; <span className="tabular font-semibold">{result.existing}</span> already in the inventory
                </>
              )}
              . {result.created > 0 && 'They are being scanned now.'}
            </div>
          </div>
          {result.errors.length > 0 && <ImportErrors errors={result.errors} />}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <Field
            label="Endpoints"
            aside={
              <>
                <input ref={file} type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} />
                <Button size="xs" variant="ghost" icon={<FileUp />} onClick={() => file.current?.click()}>
                  Load file
                </Button>
              </>
            }
            hint={
              preview ? (
                <span>
                  {pluralize(preview.entries.length, 'endpoint')} ready
                  {preview.errors.length > 0 && <span className="text-amber-300"> · {pluralize(preview.errors.length, 'line')} with errors (skipped)</span>}
                </span>
              ) : (
                'host, host:port, https:// URLs or CSV rows (host,port,servername,label). Lines starting with # are ignored.'
              )
            }
          >
            <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={9} mono placeholder={IMPORT_PLACEHOLDER} spellCheck={false} />
          </Field>
          {preview && preview.errors.length > 0 && <ImportErrors errors={preview.errors.slice(0, 50)} />}
          <FormGrid>
            <Field label="Service">
              <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} options={serviceOptions} />
            </Field>
            <LocationField value={locationId} onChange={setLocationId} />
          </FormGrid>
          <Field label="Tags" hint="Added to every imported endpoint.">
            <TagInput value={tags} onChange={setTags} />
          </Field>
        </div>
      )}
    </Modal>
  );
}

function ImportErrors({ errors }: { errors: Array<{ line: number; text: string; error: string }> }) {
  return (
    <div className="max-h-48 overflow-y-auto rounded-lg border border-zinc-800">
      <Table>
        <THead>
          <TH className="w-14">Line</TH>
          <TH>Input</TH>
          <TH>Problem</TH>
        </THead>
        <tbody>
          {errors.map((e) => (
            <TR key={`${e.line}-${e.text}`}>
              <TD className="tabular text-zinc-500">{e.line}</TD>
              <TD className="max-w-60 truncate font-mono text-xs text-zinc-300">{e.text}</TD>
              <TD className="text-amber-300">{e.error}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

// --------------------------------------------------------------------------------------- edit

export function EditEndpointModal({ endpoint, open, onClose }: { endpoint: CertEndpoint; open: boolean; onClose: () => void }) {
  const serviceOptions = useOwnerOptions();
  const [label, setLabel] = useState(endpoint.label ?? '');
  const [address, setAddress] = useState(endpoint.address ?? '');
  const [kind, setKind] = useState<CertEndpointKind>(endpoint.kind);
  const [serviceId, setServiceId] = useState(endpoint.serviceId ?? '');
  const [locationId, setLocationId] = useState(endpoint.locationId);
  const [tags, setTags] = useState<string[]>(endpoint.tags);
  const [enabled, setEnabled] = useState(endpoint.enabled);
  const save = useUpdateEndpoint(endpoint.id, 'Endpoint saved', onClose);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Edit ${formatHostPort(endpoint.host, endpoint.port)}`}
      icon={<ShieldCheck />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="cert-edit-endpoint" loading={save.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form
        id="cert-edit-endpoint"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ label: label.trim() || null, address: address.trim() || null, kind, serviceId: serviceId || null, locationId, tags, enabled });
        }}
      >
        <FormGrid>
          <Field label="Label">
            <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={formatHostPort(endpoint.host, endpoint.port)} />
          </Field>
          <Field label="Service" hint={endpoint.source === 'monitor' ? 'Set by hand, discovery stops updating it.' : undefined}>
            <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} options={serviceOptions} />
          </Field>
          <Field label="Connect to" hint="Overrides DNS, optionally with :port. Leave empty to resolve the hostname.">
            <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Resolve hostname" mono spellCheck={false} />
          </Field>
          <Field label="Protocol" hint={isStartTlsKind(kind) ? 'Upgrades a plain-text session with STARTTLS before the handshake.' : undefined}>
            <Select value={kind} onChange={(e) => setKind(e.target.value as CertEndpointKind)} options={KIND_OPTIONS} />
          </Field>
          <LocationField value={locationId} onChange={setLocationId} automatic={endpoint.locationId ? null : endpoint.scannedFrom} />
          <Field label="Tags">
            <TagInput value={tags} onChange={setTags} />
          </Field>
        </FormGrid>
        <Toggle checked={enabled} onChange={setEnabled} label="Scan this endpoint" description="Paused endpoints keep their history but are not scanned or alerted on." />
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------ domains

export function DomainModal({ domain, open, onClose }: { domain?: CertDomain; open: boolean; onClose: () => void }) {
  const serviceOptions = useOwnerOptions();
  const [name, setName] = useState(domain?.domain ?? '');
  const [serviceId, setServiceId] = useState(domain?.serviceId ?? '');
  const [watchCt, setWatchCt] = useState(domain?.watchCt ?? true);
  const [issuers, setIssuers] = useState<string[]>(domain?.allowedIssuers ?? []);
  const [touched, setTouched] = useState(false);
  const close = () => {
    if (!domain) {
      setName('');
      setServiceId('');
      setWatchCt(true);
      setIssuers([]);
    }
    setTouched(false);
    onClose();
  };
  const add = useAddDomain(close);
  const update = useUpdateDomain(close);
  const normalized = normalizeDomain(name);
  const nameError = domain ? null : !name.trim() ? 'Enter a domain name' : !normalized ? 'Enter a domain name such as example.com' : null;

  return (
    <Modal
      open={open}
      onClose={close}
      title={domain ? `Edit ${domain.domain}` : 'Add domain'}
      description={domain ? undefined : 'Opsvorn looks up the registration (RDAP) for expiry and status, and can watch certificate transparency logs for new certificates.'}
      icon={<Globe />}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="cert-domain" loading={add.isPending || update.isPending}>
            {domain ? 'Save' : 'Add domain'}
          </Button>
        </>
      }
    >
      <form
        id="cert-domain"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (domain) update.mutate({ id: domain.id, serviceId: serviceId || null, watchCt, allowedIssuers: issuers });
          else if (!nameError) add.mutate({ domain: normalized!, serviceId: serviceId || null, watchCt, allowedIssuers: issuers });
        }}
      >
        {!domain && (
          <Field label="Domain" required error={touched ? nameError : null} hint={normalized && normalized !== name.trim() ? <>Adds {normalized}</> : 'The registered domain, e.g. example.com.'}>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="example.com" mono spellCheck={false} autoComplete="off" />
          </Field>
        )}
        <Field label="Service" hint="Paged when the registration is about to expire.">
          <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} options={serviceOptions} />
        </Field>
        <Toggle
          checked={watchCt}
          onChange={setWatchCt}
          label="Watch certificate transparency"
          description="Search the public CT logs for certificates issued for this domain and its subdomains, and flag ones you did not expect."
        />
        <Field
          label="Expected issuers"
          hint={
            <>
              Certificate authorities allowed to issue for this domain, e.g. <span className="font-mono">Let's Encrypt</span>. When empty, the domain's CAA records
              and the issuers already serving its endpoints are used.
            </>
          }
        >
          <TagInput value={issuers} onChange={setIssuers} placeholder="Add issuer…" suggestions={domain?.observedIssuers ?? []} />
        </Field>
        {domain && domain.observedIssuers.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
            Serving now:
            {domain.observedIssuers.map((i) => (
              <Badge key={i} tone="neutral">
                {i}
              </Badge>
            ))}
          </div>
        )}
      </form>
    </Modal>
  );
}
