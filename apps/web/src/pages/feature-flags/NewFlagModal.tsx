import { Code2 } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { FLAG_KEY_RE, FLAG_TYPES, RESERVED_FLAG_KEYS, type FlagType } from '@shared/flags';
import { Field, FormGrid, Input, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useAction, useServices } from '../../lib/hooks';
import { flagsApi, FLAGS } from './api';
import { defaultDrafts, parseDrafts, VariationsEditor, type VariationDraft } from './editors';

const TYPE_LABELS: Record<FlagType, string> = { boolean: 'Boolean', string: 'String', number: 'Number', json: 'JSON' };

export const slug = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|-+$/g, '')
    .slice(0, 100);

export function keyError(key: string): string | null {
  if (!key) return null;
  if (!FLAG_KEY_RE.test(key)) return 'Start with a letter or digit; use letters, digits, ".", "_" and "-"';
  if (RESERVED_FLAG_KEYS.includes(key.toLowerCase())) return `"${key}" is reserved`;
  return null;
}

export function NewFlagModal({ open, onClose, tags }: { open: boolean; onClose: () => void; tags: string[] }) {
  const navigate = useNavigate();
  const services = useServices();
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [type, setType] = useState<FlagType>('boolean');
  const [drafts, setDrafts] = useState<VariationDraft[]>(defaultDrafts('boolean'));
  const [flagTags, setFlagTags] = useState<string[]>([]);
  const [serviceId, setServiceId] = useState('');
  const [temporary, setTemporary] = useState(true);
  const [clientSide, setClientSide] = useState(false);

  const effectiveKey = keyTouched ? key : slug(name);
  const kErr = keyError(effectiveKey);
  const parsed = parseDrafts(type, drafts);
  const create = useAction(
    () =>
      flagsApi.create({
        key: effectiveKey,
        name: name.trim() || effectiveKey,
        description,
        type,
        tags: flagTags,
        temporary,
        clientSide,
        serviceId: serviceId || null,
        ...(type === 'boolean' ? {} : { variations: parsed.variations }),
      }),
    {
      invalidate: [FLAGS],
      success: (f) => `Created ${f.key}`,
      onSuccess: (f) => {
        onClose();
        navigate(`/feature-flags/${encodeURIComponent(f.key)}`);
      },
    },
  );
  const canSubmit = !!effectiveKey && !kErr && (type === 'boolean' || !parsed.error);

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title="New feature flag"
      description="Flags start off in every environment. Turn them on, target users or roll out gradually from the flag page."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} disabled={!canSubmit} onClick={() => create.mutate()}>
            Create flag
          </Button>
        </>
      }
    >
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) create.mutate();
        }}
      >
        <FormGrid>
          <Field label="Name" required>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="New checkout flow" maxLength={200} />
          </Field>
          <Field label="Key" hint={!kErr && 'Used in code; cannot change later.'} error={kErr}>
            <Input
              mono
              leading={<Code2 />}
              value={effectiveKey}
              onChange={(e) => {
                setKeyTouched(true);
                setKey(e.target.value);
              }}
              placeholder="new-checkout-flow"
              maxLength={100}
            />
          </Field>
        </FormGrid>
        <Field label="Description">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="What does this flag control?" />
        </Field>
        <Field label="Type">
          <SegmentedControl
            className="self-start"
            value={type}
            onChange={(t) => {
              setType(t);
              setDrafts(defaultDrafts(t));
            }}
            options={FLAG_TYPES.map((t) => ({ value: t, label: TYPE_LABELS[t] }))}
          />
        </Field>
        {type === 'boolean' ? (
          <p className="text-xs text-zinc-500">
            Serves <span className="font-mono text-emerald-300">true</span> (variation <span className="font-mono">on</span>) or{' '}
            <span className="font-mono text-zinc-300">false</span> (variation <span className="font-mono">off</span>).
          </p>
        ) : (
          <Field label="Variations" error={parsed.error} hint={!parsed.error && 'The first variation is served when the flag is on, the last when it is off.'}>
            <VariationsEditor type={type} drafts={drafts} onChange={setDrafts} />
          </Field>
        )}
        <FormGrid>
          <Field label="Tags">
            <TagInput value={flagTags} onChange={setFlagTags} suggestions={tags} />
          </Field>
          <Field label="Service" hint="Guards page this service's on-call.">
            <Select
              value={serviceId}
              onChange={(e) => setServiceId(e.target.value)}
              placeholder="None"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
        </FormGrid>
        <div className="grid gap-3 sm:grid-cols-2">
          <Toggle checked={temporary} onChange={setTemporary} label="Temporary" description="Release flags: listed for cleanup once fully rolled out." />
          <Toggle checked={clientSide} onChange={setClientSide} label="Client-side" description="Available to browser and mobile SDK keys." />
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
