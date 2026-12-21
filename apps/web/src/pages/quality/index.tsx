import { BadgeCheck } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the quality team: replace this whole file with the real pages.
export default function QualityPage() {
  return (
    <Planned
      title="Quality gates"
      icon={BadgeCheck}
      description="Block bad releases automatically: gates on tests, coverage and monitors, canary verification and auto-rollback."
      features={["Rules on test results, coverage, flaky tests and monitors","Deployment gates with canary analysis","Code coverage from lcov, Cobertura and JaCoCo","Test impact analysis"]}
    />
  );
}
