import { Archive, FileCode2, Sparkles } from 'lucide-react';
import { Link, useNavigate } from 'react-router';
import type { HygieneItem } from '@shared/flags';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Avatar, Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { flagsApi, FLAGS, useHygiene } from './api';
import { FlagsShell, STALE_LABELS } from './parts';

/** Flags that look ready to delete, with the evidence: what they serve, when they last ran, where the code uses them. */
export default function Cleanup() {
  useDocumentTitle('Cleanup · Feature flags');
  const hygiene = useHygiene();
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const items = hygiene.data ?? [];
  return (
    <FlagsShell
      title="Cleanup"
      description="Temporary flags serving one variation in production for 30 days, and flags no SDK evaluated for 7 days. Remove them from code, then archive."
      actions={
        <ButtonLink to="/feature-flags/setup#code-refs" variant="secondary" icon={<FileCode2 />}>
          Scan code in CI
        </ButtonLink>
      }
    >
      {hygiene.isLoading ? (
        <LoadingState />
      ) : hygiene.error ? (
        <ErrorState error={hygiene.error} onRetry={() => void hygiene.refetch()} />
      ) : !items.length ? (
        <Card>
          <EmptyState icon={<Sparkles />} title="Nothing to clean up" description="Every flag is in use and none has finished rolling out. Flag debt shows up here as soon as it appears." />
        </Card>
      ) : (
        <>
          <p className="mb-3 text-xs text-zinc-500">
            {pluralize(items.length, 'flag')} · {pluralize(items.filter((i) => i.codeRefs === 0).length, 'flag')} with no code references, safe to archive
          </p>
          <Card>
            <Table>
              <THead>
                <TH>Flag</TH>
                <TH>Why</TH>
                <TH>Serving in production</TH>
                <TH>Last evaluated</TH>
                <TH priority={3}>In code</TH>
                <TH>Owner</TH>
                {canEdit && <TH className="w-px" />}
              </THead>
              <tbody>
                {items.map((i) => (
                  <Row key={i.key} item={i} canEdit={canEdit} onOpen={() => navigate(`/feature-flags/${encodeURIComponent(i.key)}`)} />
                ))}
              </tbody>
            </Table>
          </Card>
        </>
      )}
    </FlagsShell>
  );
}

function Row({ item: i, canEdit, onOpen }: { item: HygieneItem; canEdit: boolean; onOpen: () => void }) {
  const archive = useAction(() => flagsApi.archive(i.key), { invalidate: [FLAGS], success: `Archived ${i.key}` });
  const confirmArchive = async () => {
    const ok = await confirmDialog({
      title: `Archive ${i.name}?`,
      message:
        i.codeRefs > 0
          ? `Code still references this flag in ${pluralize(i.codeRefs, 'place')}. Once archived, SDKs get FLAG_NOT_FOUND and fall back to the default value in code.`
          : 'SDKs get FLAG_NOT_FOUND and fall back to the default value in code. You can restore it from the archived list.',
      confirmLabel: 'Archive flag',
      danger: i.codeRefs > 0,
    });
    if (ok) archive.mutate();
  };
  return (
    <TR onClick={onOpen}>
      <TD>
        <div className="flex items-center gap-1.5">
          <Link to={`/feature-flags/${encodeURIComponent(i.key)}`} className="max-w-56 truncate font-medium text-zinc-100 hover:text-accent-300" onClick={(e) => e.stopPropagation()}>
            {i.name}
          </Link>
          {i.temporary && <Badge tone="neutral">Temporary</Badge>}
        </div>
        <div className="whitespace-nowrap font-mono text-[11px] text-zinc-500">{i.key}</div>
      </TD>
      <TD>
        <div className="flex flex-wrap gap-1">
          {i.reasons.map((r) => (
            <Badge key={r} tone={r === 'fully_rolled_out' ? 'emerald' : 'orange'}>
              {STALE_LABELS[r]}
            </Badge>
          ))}
        </div>
      </TD>
      <TD className="text-xs">
        {i.servedVariation ? (
          <>
            <span className="font-mono text-zinc-200">{i.servedVariation}</span>
            {i.since && <div className="whitespace-nowrap text-zinc-500">to everyone since {relativeTime(i.since)}</div>}
          </>
        ) : (
          <span className="text-zinc-600">Mixed</span>
        )}
      </TD>
      <TD className="whitespace-nowrap text-xs text-zinc-400">
        <RelativeTime value={i.lastEvaluatedAt} fallback="Never" />
      </TD>
      <TD priority={3} className="whitespace-nowrap text-xs">
        {i.codeRefs > 0 ? (
          <Link to={`/feature-flags/${encodeURIComponent(i.key)}?tab=monitoring`} className="text-amber-300 hover:underline" onClick={(e) => e.stopPropagation()}>
            {pluralize(i.codeRefs, 'reference')}
          </Link>
        ) : (
          <span className="text-emerald-300">None found</span>
        )}
      </TD>
      <TD>
        {i.owner ? (
          <span className="flex items-center gap-1.5 whitespace-nowrap text-xs text-zinc-300">
            <Avatar name={i.owner.name} size="xs" />
            {i.owner.name}
          </span>
        ) : (
          <span className="text-xs text-zinc-600">No owner</span>
        )}
      </TD>
      {canEdit && (
        <TD onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="ghost" icon={<Archive />} loading={archive.isPending} onClick={() => void confirmArchive()}>
            Archive
          </Button>
        </TD>
      )}
    </TR>
  );
}

