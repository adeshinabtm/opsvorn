import { PlaneLanding } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the ddcompat team: replace this whole file with the real pages.
export default function DatadogMigrationPage() {
  return (
    <Planned
      title="Migrate from Datadog"
      icon={PlaneLanding}
      description="Use the Datadog API, Terraform provider and CLI against Opsvorn, and move monitors, dashboards, SLOs and synthetic tests across in one guided migration."
      features={["Datadog API compatibility for monitors, dashboards, SLOs, downtimes and synthetic tests", "Datadog query and monitor translation", "Account migration with a reviewed plan", "Dual shipping side by side before cut-over"]}
    />
  );
}
