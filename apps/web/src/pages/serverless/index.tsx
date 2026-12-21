import { Zap } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the serverless team: replace this whole file with the real pages.
export default function ServerlessPage() {
  return (
    <Planned
      title="Serverless"
      icon={Zap}
      description="Every function across AWS Lambda, Step Functions, Azure Functions, Cloud Run and edge platforms: invocations, cold starts, cost and traces in one view."
      features={["Function list and detail with invocations, errors, duration and cost", "Cold start analysis and memory and timeout recommendations", "Step Functions execution traces", "Lambda extension and handler wrappers for Node.js and Python"]}
    />
  );
}
