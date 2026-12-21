import { CalendarClock, MonitorCheck, PlaneLanding } from 'lucide-react';
import { PageHeader } from '../../components/data';
import { ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';

export default function DatadogMigrationPage() {
  useDocumentTitle('Migrate from Datadog');
  const admin = useCan('admin');
  return (
    <>
      <PageHeader title="Migrate from Datadog" icon={<PlaneLanding />} description="Bring your exported JSON. Review changes before applying them to this workspace." />
      <div className="grid max-w-4xl gap-4 md:grid-cols-2">
        <Card className="space-y-4 p-5">
          <h2 className="font-semibold text-zinc-100">On-call schedules and policies</h2>
          <p className="text-sm text-zinc-400">Keep rotation order, coverage windows and overrides. Match people to existing Opsvorn responders.</p>
          {admin ? <ButtonLink to="/schedules/import?from=datadog" icon={<CalendarClock />}>Import on-call setup</ButtonLink> : <p className="text-sm text-zinc-500">An admin can import on-call settings.</p>}
        </Card>
        <Card className="space-y-4 p-5">
          <h2 className="font-semibold text-zinc-100">Monitors</h2>
          <p className="text-sm text-zinc-400">Translate monitor queries and map notification handles to your channels in Configuration as code.</p>
          <ButtonLink to="/config-as-code?tab=import&from=datadog" icon={<MonitorCheck />}>Convert monitors</ButtonLink>
        </Card>
      </div>
    </>
  );
}
