import { Cpu } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the hostagent team: replace this whole file with the real pages.
export default function AgentPage() {
  return (
    <Planned
      title="Opsvorn Agent"
      icon={Cpu}
      description="One lightweight agent for every host: live processes, log files, DogStatsD, OpenMetrics and integration checks, with autodiscovery."
      features={["Live processes with per-process CPU and memory","Log file tailing with rotation and multiline","DogStatsD and OpenMetrics scraping","Integration checks for Nginx, Redis, Postgres and more"]}
    />
  );
}
