import { Syringe } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the ssi team: replace this whole file with the real pages.
export default function InstrumentationPage() {
  return (
    <Planned
      title="Instrumentation"
      icon={Syringe}
      description="Instrument every application on a host in one step, with no code changes, and see which processes are instrumented."
      features={["One-line host install with automatic APM for Node.js, Python, Java and .NET", "Per-service allow and deny rules", "Instrumentation status per host and process", "Remote enable and disable"]}
    />
  );
}
