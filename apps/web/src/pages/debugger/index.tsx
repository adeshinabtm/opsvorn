import { Bug } from 'lucide-react';
import { Planned } from '../_planned/Planned';

export default function DebuggerPage() {
  return (
    <Planned
      title="Live debugger"
      icon={Bug}
      description="Attaching live probes to a running process is not available yet. You can investigate data your applications already send."
      alternatives={[
        { to: '/logs', label: 'Search logs', description: 'Filter by service, inspect attributes or follow live logs.' },
        { to: '/apm/traces', label: 'Inspect traces', description: 'Follow a request through its spans to locate slow or failing operations.' },
      ]}
    />
  );
}
