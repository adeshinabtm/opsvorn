import { TabletSmartphone } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the mobiletest team: replace this whole file with the real pages.
export default function MobileTestsPage() {
  return (
    <Planned
      title="Mobile app tests"
      icon={TabletSmartphone}
      description="Test your iOS and Android apps on real devices and emulators: record flows, run them on a schedule and in CI, and page when a release breaks."
      features={["Upload APK and IPA builds","Record taps, typing, swipes and assertions","Run on device farms or your own Appium grid","Per-step screenshots, logs and timings"]}
    />
  );
}
