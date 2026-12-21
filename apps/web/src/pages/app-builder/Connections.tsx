import { ExternalLink, KeyRound, Lock, PlugZap } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useHasPermission } from '../auth/api';
import { useConnections } from './api';
import { AppBuilderNav } from './common';

/** Apps use the workflow connections (one credential store); this lists what queries can pick. */
export default function ConnectionsPage() {
  useDocumentTitle('App connections');
  const canManage = useCan('admin');
  const canBuild = useHasPermission('apps.write');
  const list = useConnections(canBuild);
  if (!canBuild) return <ErrorState denied error={new Error('You need the Build apps permission to view app connections.')} />;
  const items = list.data ?? [];
  return (
    <>
      <PageHeader
        title="Connections"
        description="HTTP and Kubernetes queries call APIs through stored connections, so apps never hold secrets: the server adds the credentials, and app users only see results."
        back={{ to: '/app-builder', label: 'Apps' }}
        actions={
          canManage && (
            <ButtonLink to="/workflows/connections" icon={<ExternalLink />}>
              Manage connections
            </ButtonLink>
          )
        }
      />
      <AppBuilderNav />
      <Card>
        {list.isLoading ? (
          <LoadingState />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : !items.length ? (
          <EmptyState
            icon={<PlugZap />}
            title="No connections yet"
            description="Add an HTTP API or Kubernetes cluster under Workflows → Connections; it becomes available to app queries and workflow steps alike."
            action={
              canManage && (
                <ButtonLink to="/workflows/connections" variant="primary" icon={<KeyRound />}>
                  Add a connection
                </ButtonLink>
              )
            }
          />
        ) : (
          <Table>
            <THead>
              <TH>Name</TH>
              <TH>Kind</TH>
              <TH>Description</TH>
              <TH>Source</TH>
            </THead>
            <tbody>
              {items.map((c) => (
                <TR key={c.id}>
                  <TD>
                    <span className="flex items-center gap-1.5 text-zinc-100">
                      <Lock className="size-3.5 text-zinc-500" />
                      {c.name}
                    </span>
                  </TD>
                  <TD>
                    <Badge tone="sky">{c.kind}</Badge>
                  </TD>
                  <TD className="max-w-md truncate text-zinc-400">{c.description || '—'}</TD>
                  <TD className="text-zinc-400">{c.source}</TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </>
  );
}
