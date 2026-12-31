import { SquareFunction } from 'lucide-react';
import { PageHeader } from '../../components/data';
import { ButtonLink } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { SourceSetup } from '../data-sources/GetStarted';
import { GUIDES } from '../data-sources/guides';

const guides = GUIDES.filter((g) => g.id === 'prometheus-remote-write' || g.id === 'prometheus-scrape');

export default function PrometheusPage() {
  useDocumentTitle('Prometheus intake');
  return (
    <>
      <PageHeader
        title="Prometheus intake"
        icon={<SquareFunction />}
        description="Stream samples with remote write or let Opsvorn scrape an exporter. Explore the results in Metrics. This is not a PromQL query endpoint for external dashboards."
        actions={<ButtonLink to="/metrics">Explore metrics</ButtonLink>}
      />
      <SourceSetup guides={guides} />
    </>
  );
}
