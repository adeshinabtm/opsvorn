import { BadgeCheck } from 'lucide-react';
import { Planned } from '../_planned/Planned';

export default function QualityPage() {
  return (
    <Planned
      title="Quality gates"
      icon={BadgeCheck}
      description="Combined release gates and automatic rollback based on coverage and monitor results are not available yet."
      alternatives={[
        { to: '/ci', label: 'Review CI results', description: 'Inspect failing jobs, tests and build times for your pipelines.' },
        { to: '/synthetics/ci', label: 'Check synthetic runs', description: 'Review API and browser test batches submitted by CI.' },
        { to: '/code-security/settings', label: 'Code security gate', description: 'Review which findings should fail a code security check.' },
      ]}
    />
  );
}
