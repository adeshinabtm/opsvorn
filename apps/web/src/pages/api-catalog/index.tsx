import { Braces } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the apicatalog team: replace this whole file with the real pages.
export default function ApiCatalogPage() {
  return (
    <Planned
      title="API catalog"
      icon={Braces}
      description="Every API endpoint your services expose, discovered from traffic and OpenAPI specs, with owners, performance, tests and risks."
      features={["Endpoints discovered from traces","OpenAPI import, drift and breaking changes","Latency, errors and traffic per endpoint","Generated API tests and monitors"]}
    />
  );
}
