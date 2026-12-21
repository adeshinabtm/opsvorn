import { Construction } from 'lucide-react';
import { EmptyState } from '../../../components/data';
import { Card } from '../../../components/ui';

/** Stand-in shown until a provider's setup page is built. */
export function ProviderPlaceholder({ label }: { label: string }) {
  return (
    <Card>
      <EmptyState icon={<Construction />} title={`${label} setup is on its way`} description="Use OpenTelemetry or the HTTP intake from Get started in the meantime." />
    </Card>
  );
}
