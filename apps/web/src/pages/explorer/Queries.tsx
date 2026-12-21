// Saved queries: everything the user can open, with who owns it, whether it is shared and which
// reports and SQL monitors use it.
import { useQueryClient } from '@tanstack/react-query';
import { Bookmark, CalendarClock, Copy, Pencil, Plus, Siren, Trash2, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, ButtonLink, Card, IconButton } from '../../components/ui';
import { http } from '../../lib/api';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { KEY, useReports, useSavedQueries, useSqlMonitors, type SavedQuery } from './api';
import { SaveQueryModal } from './Editor';
import { useOwnerName } from './forms';
import { ExplorerHeader, useParam } from './shared';

type Scope = 'all' | 'mine' | 'shared';

export default function Queries() {
  useDocumentTitle('Saved queries');
  const user = useUser();
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const queries = useSavedQueries();
  const reports = useReports();
  const monitors = useSqlMonitors();
  const ownerName = useOwnerName();
  const [search, setSearch] = useParam('search');
  const [scopeParam, setScope] = useParam('scope', 'all');
  const scope = (['all', 'mine', 'shared'].includes(scopeParam) ? scopeParam : 'all') as Scope;
  const [editing, setEditing] = useState<SavedQuery | null>(null);

  const usage = useMemo(() => {
    const m = new Map<string, { reports: number; monitors: number }>();
    const get = (id: string) => m.get(id) ?? (m.set(id, { reports: 0, monitors: 0 }), m.get(id)!);
    for (const r of reports.data ?? []) get(r.queryId).reports++;
    for (const mo of monitors.data ?? []) if (mo.queryId) get(mo.queryId).monitors++;
    return m;
  }, [reports.data, monitors.data]);

  const all = queries.data ?? [];
  const mine = all.filter((q) => q.ownerId === user.id).length;
  const shared = all.filter((q) => q.shared).length;
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return all
      .filter((q) => (scope === 'mine' ? q.ownerId === user.id : scope === 'shared' ? q.shared : true))
      .filter((q) => !needle || `${q.name}\n${q.description}\n${q.sql}`.toLowerCase().includes(needle))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [all, scope, search, user.id]);

  const duplicate = useAction(
    (q: SavedQuery) =>
      http.post<SavedQuery>('/explorer/queries', { name: `${q.name} (copy)`.slice(0, 200), description: q.description, sql: q.sql, params: q.params, view: q.view, shared: false }),
    { invalidate: [[KEY, 'queries']], success: (q) => `Created “${q.name}”` },
  );
  const remove = useAction((q: SavedQuery) => http.del(`/explorer/queries/${q.id}`), {
    invalidate: [[KEY]],
    success: (_, q) => `Deleted “${q.name}”`,
  });
  const askRemove = async (q: SavedQuery) => {
    const u = usage.get(q.id);
    const ok = await confirmDialog({
      title: `Delete “${q.name}”?`,
      message: u?.reports
        ? `${pluralize(u.reports, 'scheduled report')} using this query will be deleted too.${u.monitors ? ' SQL monitors keep their own copy of the SQL.' : ''}`
        : 'Dashboard widgets and links that point at this query will stop working.',
      confirmLabel: 'Delete query',
      danger: true,
    });
    if (ok) remove.mutate(q);
  };

  return (
    <div>
      <ExplorerHeader
        tab="queries"
        actions={
          <ButtonLink to="/explorer" size="sm" icon={<Plus />}>
            New query
          </ButtonLink>
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Search names, descriptions and SQL…" className="w-full sm:w-80" />
        <SegmentedControl<Scope>
          size="sm"
          value={scope}
          onChange={(v) => setScope(v)}
          options={[
            { value: 'all', label: 'All', count: all.length },
            { value: 'mine', label: 'Mine', count: mine },
            { value: 'shared', label: 'Shared', count: shared },
          ]}
        />
      </div>
      <Card>
        {queries.isLoading ? (
          <div className="p-10 text-center text-sm text-zinc-500">Loading…</div>
        ) : !rows.length ? (
          <EmptyState
            icon={<Bookmark />}
            title={all.length ? 'No queries match' : 'No saved queries yet'}
            description={
              all.length
                ? 'Try another search or scope.'
                : 'Save a query from the editor to share it, schedule it as a report, page on it with a SQL monitor or put it on a dashboard.'
            }
            action={
              !all.length && (
                <ButtonLink to="/explorer" variant="primary" icon={<Plus />}>
                  Write a query
                </ButtonLink>
              )
            }
          />
        ) : (
          <Table>
            <THead>
              <TH>Name</TH>
              <TH>SQL</TH>
              <TH>Owner</TH>
              <TH>Used by</TH>
              <TH>Updated</TH>
              <TH className="w-px" />
            </THead>
            <tbody>
              {rows.map((q) => {
                const u = usage.get(q.id);
                return (
                  <TR key={q.id}>
                    <TD className="max-w-[20rem]">
                      <div className="flex items-center gap-2">
                        <Link to={`/explorer?q=${q.id}`} className="truncate font-medium text-zinc-100 hover:text-accent-200 hover:underline">
                          {q.name}
                        </Link>
                        {q.shared && (
                          <Badge tone="sky" icon={<Users />} title="Everyone can see and run this query">
                            Shared
                          </Badge>
                        )}
                      </div>
                      {q.description && <p className="mt-0.5 truncate text-xs text-zinc-500">{q.description}</p>}
                    </TD>
                    <TD className="w-full max-w-0">
                      <code className="block truncate font-mono text-[11.5px] text-zinc-400" title={q.sql}>
                        {sqlPreview(q.sql)}
                      </code>
                    </TD>
                    <TD className="whitespace-nowrap text-zinc-300">{ownerName(q.ownerId)}</TD>
                    <TD className="whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        {u?.reports ? (
                          <Badge tone="violet" icon={<CalendarClock />}>
                            {pluralize(u.reports, 'report')}
                          </Badge>
                        ) : null}
                        {u?.monitors ? (
                          <Badge tone="rose" icon={<Siren />}>
                            {pluralize(u.monitors, 'monitor')}
                          </Badge>
                        ) : null}
                        {!u?.reports && !u?.monitors && <span className="text-zinc-600">—</span>}
                      </div>
                    </TD>
                    <TD className="whitespace-nowrap text-zinc-400">
                      <RelativeTime value={q.updatedAt} />
                    </TD>
                    <TD>
                      <div className="flex items-center justify-end gap-0.5">
                        <ButtonLink to={`/explorer?q=${q.id}`} size="xs" variant="ghost">
                          Open
                        </ButtonLink>
                        {canWrite && (
                          <>
                            <IconButton
                              label="Schedule report"
                              size="sm"
                              onClick={() => navigate('/explorer/reports', { state: { reportDraft: { queryId: q.id, name: q.name } } })}
                            >
                              <CalendarClock />
                            </IconButton>
                            <IconButton
                              label="Create SQL monitor"
                              size="sm"
                              onClick={() => navigate('/explorer/monitors', { state: { monitorDraft: { sql: q.sql, params: q.params, name: q.name, queryId: q.id } } })}
                            >
                              <Siren />
                            </IconButton>
                            <IconButton label="Duplicate" size="sm" disabled={duplicate.isPending} onClick={() => duplicate.mutate(q)}>
                              <Copy />
                            </IconButton>
                          </>
                        )}
                        {q.canEdit && (
                          <>
                            <IconButton label="Name & sharing" size="sm" onClick={() => setEditing(q)}>
                              <Pencil />
                            </IconButton>
                            <IconButton label="Delete" size="sm" className="hover:text-rose-300" onClick={() => void askRemove(q)}>
                              <Trash2 />
                            </IconButton>
                          </>
                        )}
                      </div>
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      <SaveQueryModal
        mode={editing ? 'details' : null}
        onClose={() => setEditing(null)}
        saved={editing}
        body={{ sql: editing?.sql ?? '', params: editing?.params ?? {}, view: editing?.view ?? {} }}
        onSaved={() => {
          setEditing(null);
          void qc.invalidateQueries({ queryKey: [KEY, 'queries'] });
        }}
      />
    </div>
  );
}

/** The query on one line, without comments, for the list. */
function sqlPreview(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
