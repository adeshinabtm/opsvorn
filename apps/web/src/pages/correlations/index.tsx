import { Combine } from 'lucide-react';
import { Planned } from '../_planned/Planned';

export default function CorrelationsPage() {
  return (
    <Planned
      title="Event correlation"
      icon={Combine}
      description="Automatically grouping related alerts across services using learned patterns is not available yet."
      alternatives={[
        { to: '/insights', label: 'Investigate anomalies', description: 'See related changes in error rates, latency, throughput and deployments.' },
        { to: '/events', label: 'Compare events', description: 'Filter the timeline by service and time to see what changed before an alert.' },
      ]}
    />
  );
}
