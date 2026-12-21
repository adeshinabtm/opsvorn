import { ShieldBan } from 'lucide-react';
import { Planned } from '../_planned/Planned';

export default function WorkloadSecurityPage() {
  return (
    <Planned
      title="Workload protection"
      icon={ShieldBan}
      description="Host runtime protection and file integrity monitoring are not available yet. The checks below use reported configuration and package information."
      alternatives={[
        { to: '/cloud-security', label: 'Review cloud resources', description: 'See reported configuration findings and affected resources by account.' },
        { to: '/app-security/sboms', label: 'Review software inventories', description: 'Compare application dependencies with published advisories.' },
      ]}
    />
  );
}
