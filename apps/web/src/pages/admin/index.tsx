import { HardDrive } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the selfhost team: replace this whole file with the real pages.
export default function AdminPage() {
  return (
    <Planned
      title="System"
      icon={HardDrive}
      description="Run Opsvorn yourself with confidence: cluster health, storage, backups, upgrades and self-monitoring."
      features={["Cluster nodes, leader and background loop health", "Storage by area with growth forecast", "Backups and restore", "Upgrade checks and migrations"]}
    />
  );
}
