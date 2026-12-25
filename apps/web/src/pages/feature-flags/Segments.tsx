import { Code2, Plus, UsersRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { RESERVED_FLAG_KEYS, SEGMENT_KEY_RE, type FlagSegment } from '@shared/flags';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, SearchInput, TagInput, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { flagsApi, FLAGS, useSegments } from './api';
import { slug } from './NewFlagModal';
import { FlagsShell, useParam } from './parts';

export default function Segments() {
  useDocumentTitle('Segments · Feature flags');
  const canEdit = useCan('responder');
  const segments = useSegments();
  const [q, setQ] = useParam<string>('q', '');
  const [createOpen, setCreateOpen] = useState(false);
  const navigate = useNavigate();
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (segments.data ?? []).filter((s) => !needle || [s.key, s.name, s.description, ...s.tags].some((x) => x.toLowerCase().includes(needle)));
  }, [segments.data, q]);
  const create = canEdit && (
    <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
      New segment
    </Button>
  );
  return (
    <FlagsShell title="Segments" description="Reusable groups of users for targeting, shared by every flag and environment. Changes apply immediately." actions={create}>
      {createOpen && <NewSegmentModal onClose={() => setCreateOpen(false)} />}
      {segments.isLoading ? (
        <LoadingState />
      ) : segments.error ? (
        <ErrorState error={segments.error} onRetry={() => void segments.refetch()} />
      ) : !segments.data?.length ? (
        <Card>
          <EmptyState
            icon={<UsersRound />}
            title="No segments yet"
            description="Group users once — beta testers, internal staff, enterprise accounts — and target them from any flag with “is in segment”."
            action={create}
          />
        </Card>
      ) : (
        <>
          <div className="mb-3 flex items-center gap-3">
            <SearchInput value={q} onChange={setQ} placeholder="Search segments…" className="sm:w-72" />
            <span className="text-xs text-zinc-500">{pluralize(list.length, 'segment')}</span>
          </div>
          <Card>
            <Table>
              <THead>
                <TH>Segment</TH>
                <TH>Membership</TH>
                <TH>Used by</TH>
                <TH>Tags</TH>
                <TH className="text-right">Updated</TH>
              </THead>
              <tbody>
                {list.map((s) => (
                  <TR key={s.id} onClick={() => navigate(`/feature-flags/segments/${encodeURIComponent(s.key)}`)}>
                    <TD className="max-w-md">
                      <Link to={`/feature-flags/segments/${encodeURIComponent(s.key)}`} className="font-medium text-zinc-100 hover:text-accent-300" onClick={(e) => e.stopPropagation()}>
                        {s.name}
                      </Link>
                      <div className="truncate font-mono text-[11px] text-zinc-500">{s.key}</div>
                      {s.description && <div className="mt-0.5 truncate text-xs text-zinc-500">{s.description}</div>}
                    </TD>
                    <TD className="text-xs text-zinc-400">{membership(s)}</TD>
                    <TD>
                      {s.usedBy.length === 0 ? (
                        <span className="text-xs text-zinc-600">Not used</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {s.usedBy.slice(0, 3).map((k) => (
                            <Badge key={k} tone="neutral" className="font-mono">
                              {k}
                            </Badge>
                          ))}
                          {s.usedBy.length > 3 && <Badge tone="neutral">+{s.usedBy.length - 3}</Badge>}
                        </div>
                      )}
                    </TD>
                    <TD>
                      <div className="flex flex-wrap gap-1">
                        {s.tags.map((t) => (
                          <Badge key={t} tone="slate">
                            {t}
                          </Badge>
                        ))}
                      </div>
                    </TD>
                    <TD className="text-right text-xs text-zinc-500">
                      <RelativeTime value={s.updatedAt} />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
            {list.length === 0 && <p className="px-4 py-6 text-center text-xs text-zinc-500">No segment matches “{q}”.</p>}
          </Card>
        </>
      )}
    </FlagsShell>
  );
}

export function membership(s: Pick<FlagSegment, 'included' | 'excluded' | 'rules'>): string {
  const parts = [
    s.included.length && `${formatNumber(s.included.length)} included`,
    s.excluded.length && `${formatNumber(s.excluded.length)} excluded`,
    s.rules.length && pluralize(s.rules.length, 'rule'),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Empty';
}

function segmentKeyError(key: string): string | null {
  if (!key) return null;
  if (!SEGMENT_KEY_RE.test(key)) return 'Start with a letter or digit; use letters, digits, ".", "_" and "-"';
  if (RESERVED_FLAG_KEYS.includes(key.toLowerCase())) return `"${key}" is reserved`;
  return null;
}

function NewSegmentModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const effectiveKey = keyTouched ? key : slug(name);
  const kErr = segmentKeyError(effectiveKey);
  const create = useAction(
    () => flagsApi.createSegment({ key: effectiveKey, name: name.trim() || effectiveKey, description, tags, included: [], excluded: [], rules: [] }),
    {
      invalidate: [FLAGS],
      success: (s) => `Created segment ${s.key}`,
      onSuccess: (s) => {
        onClose();
        navigate(`/feature-flags/segments/${encodeURIComponent(s.key)}`);
      },
    },
  );
  const canSubmit = !!effectiveKey && !kErr;
  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      title="New segment"
      description="Add members by key or by rules on the next screen."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} disabled={!canSubmit} onClick={() => create.mutate()}>
            Create segment
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) create.mutate();
        }}
      >
        <FormGrid>
          <Field label="Name" required>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Beta testers" maxLength={200} />
          </Field>
          <Field label="Key" error={kErr} hint={!kErr && 'Used in rules and SDK configs.'}>
            <Input
              mono
              leading={<Code2 />}
              value={effectiveKey}
              onChange={(e) => {
                setKeyTouched(true);
                setKey(e.target.value);
              }}
              placeholder="beta-testers"
              maxLength={100}
            />
          </Field>
        </FormGrid>
        <Field label="Description">
          <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Who is in this segment?" maxLength={2000} />
        </Field>
        <Field label="Tags">
          <TagInput value={tags} onChange={setTags} />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
