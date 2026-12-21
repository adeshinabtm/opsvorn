import { Bug } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the debugger team: replace this whole file with the real pages.
export default function DebuggerPage() {
  return (
    <Planned
      title="Live debugger"
      icon={Bug}
      description="Add logs, snapshots and metrics to running services without redeploying."
      features={["Log, snapshot, metric and span probes", "Captured local variables with redaction", "Node.js and Python libraries", "Rate limits, expiry and audit"]}
    />
  );
}
