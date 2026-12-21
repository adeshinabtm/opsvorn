import { ShieldBan } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the workload team: replace this whole file with the real pages.
export default function WorkloadSecurityPage() {
  return (
    <Planned
      title="Workload protection"
      icon={ShieldBan}
      description="Runtime threat detection, file integrity monitoring and vulnerability management for hosts and containers."
      features={["Falco-compatible runtime rules","File integrity monitoring","Host and container vulnerabilities from SBOMs","Security inbox prioritised by exposure"]}
    />
  );
}
