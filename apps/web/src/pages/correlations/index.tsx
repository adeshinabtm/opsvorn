import { Combine } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the aiops team: replace this whole file with the real pages.
export default function CorrelationsPage() {
  return (
    <Planned
      title="Event correlation"
      icon={Combine}
      description="Turn alert storms into a handful of situations: correlate alerts and events across services by time, topology and content, and find the root cause."
      features={["Correlation by time, service topology and similarity","Learned co-occurrence patterns","Probable root cause and triggering change","Monitor quality and threshold tuning"]}
    />
  );
}
