import { Boxes, Plus, Wrench } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useCan } from '../../lib/auth';
import { formatDateTime } from '../../lib/format';
import { useDocumentTitle, useServices } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { ServiceModal } from './ServiceModal';

export default function ServiceList() {
  useDocumentTitle('Services');
  const isAdmin = useCan('admin');
  const navigate = useNavigate();
  const services = useServices();
  const [q, setQ] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const list = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (services.data ?? []).filter((s) => !term || s.name.toLowerCase().includes(term) || s.description.toLowerCase().includes(term));
  }, [services.data, q]);

  return (
    <>
      <PageHeader
        title="Services"
        description="Group monitors and integrations, and decide which escalation policy pages for them."
        actions={
          isAdmin && (
            <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
              New service
            </Button>
          )
        }
      />
      {createOpen && <ServiceModal open onClose={() => setCreateOpen(false)} />}

      {services.isLoading ? (
        <LoadingState />
      ) : services.error ? (
        <ErrorState error={services.error} onRetry={() => void services.refetch()} />
      ) : !services.data?.length ? (
        <Card>
          <EmptyState
            icon={<Boxes />}
            title="No services yet"
            description="Create a service for each system you operate — then attach monitors and integrations through the Opsvorn Events API or compatible webhooks."
            action={
              isAdmin && (
                <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
                  New service
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <>
          <div className="mb-3">
            <SearchInput value={q} onChange={setQ} placeholder="Search services…" className="sm:w-72" />
          </div>
          <Card className="overflow-hidden">
            <Table>
              <THead>
                <TH>Service</TH>
                <TH className="hidden sm:table-cell">Escalation policy</TH>
                <TH>Open alerts</TH>
                <TH className="hidden text-right sm:table-cell">Monitors</TH>
              </THead>
              <tbody>
                {list.map((s) => (
                  <TR key={s.id} onClick={() => navigate(`/services/${s.id}`)}>
                    <TD className="max-w-0 max-sm:w-full sm:max-w-lg">
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-zinc-200">{s.name}</span>
                        {s.inMaintenance && (
                          <Badge tone="sky" icon={<Wrench />} title={s.maintenanceUntil ? `Until ${formatDateTime(s.maintenanceUntil)}` : undefined}>
                            Maintenance
                          </Badge>
                        )}
                      </div>
                      {s.description && <div className="truncate text-xs text-zinc-500">{s.description}</div>}
                    </TD>
                    <TD className="hidden sm:table-cell">
                      {s.escalationPolicyId ? (
                        <Link
                          to={`/escalation-policies/${s.escalationPolicyId}`}
                          onClick={(e) => e.stopPropagation()}
                          className="text-xs text-zinc-300 hover:text-zinc-50"
                        >
                          {s.policyName}
                        </Link>
                      ) : (
                        <span className="text-xs text-amber-300/80">None — nobody is paged</span>
                      )}
                    </TD>
                    <TD>
                      <div className="flex gap-1.5 max-sm:flex-col max-sm:items-start">
                        {s.openAlerts.triggered > 0 && <Badge tone="rose">{s.openAlerts.triggered} triggered</Badge>}
                        {s.openAlerts.acknowledged > 0 && <Badge tone="amber">{s.openAlerts.acknowledged} acked</Badge>}
                        {!s.openAlerts.triggered && !s.openAlerts.acknowledged && <span className="text-xs text-zinc-600">—</span>}
                      </div>
                    </TD>
                    <TD className="tabular hidden text-right text-xs text-zinc-400 sm:table-cell">{s.monitorCount}</TD>
                  </TR>
                ))}
                {!list.length && (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-xs text-zinc-500">
                      No services match “{q}”.
                    </td>
                  </tr>
                )}
              </tbody>
            </Table>
          </Card>
        </>
      )}
    </>
  );
}
