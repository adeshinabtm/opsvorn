import { Syringe } from 'lucide-react';
import { PageHeader } from '../../components/data';
import { ButtonLink } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { SourceSetup } from '../data-sources/GetStarted';
import { GUIDES } from '../data-sources/guides';

const guides = GUIDES.filter((g) => ['otel-collector', 'otel-sdk', 'sdk-node', 'sdk-python'].includes(g.id));

export default function InstrumentationPage() {
  useDocumentTitle('Instrumentation');
  return (
    <>
      <PageHeader
        title="Instrumentation"
        icon={<Syringe />}
        description="Use an SDK to instrument your application or route existing telemetry through a collector. The Opsvorn Agent collects host metrics and selected logs; traces require application instrumentation."
        actions={<ButtonLink to="/agent">Set up Opsvorn Agent</ButtonLink>}
      />
      <SourceSetup guides={guides} />
    </>
  );
}
