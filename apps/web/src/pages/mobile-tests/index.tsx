import { TabletSmartphone } from 'lucide-react';
import { Planned } from '../_planned/Planned';

export default function MobileTestsPage() {
  return (
    <Planned
      title="Mobile app tests"
      icon={TabletSmartphone}
      description="Running native iOS and Android builds on devices or emulators is not available yet. Browser tests exercise websites, not installed apps."
      alternatives={[
        { to: '/synthetics', label: 'Test a website', description: 'Run a browser journey with a mobile viewport or test an API.' },
        { to: '/mobile', label: 'Monitor installed apps', description: 'Review real sessions, crashes and performance by release in Mobile RUM.' },
      ]}
    />
  );
}
