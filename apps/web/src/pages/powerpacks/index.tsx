import { LayoutTemplate } from 'lucide-react';
import { Planned } from '../_planned/Planned';

export default function PowerpacksPage() {
  return (
    <Planned
      title="Powerpacks"
      icon={LayoutTemplate}
      description="Synchronizing a group of widgets across multiple dashboards is not available yet."
      alternatives={[
        { to: '/dashboards', label: 'Open dashboards', description: 'Start from a preset or import a dashboard from JSON.' },
        { to: '/integrations', label: 'Browse integration packs', description: 'Find ready-made dashboards and monitors for the services you use.' },
      ]}
    />
  );
}
