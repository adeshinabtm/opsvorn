import { SquareFunction } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the promql team: replace this whole file with the real pages.
export default function PrometheusPage() {
  return (
    <Planned
      title="Prometheus & Grafana"
      icon={SquareFunction}
      description="Query everything with PromQL, import Prometheus rules and point Grafana at Opsvorn as a Prometheus data source."
      features={["Prometheus HTTP query API (instant, range, labels, series)", "PromQL explorer with autocomplete", "Alerting and recording rule import", "Grafana data source setup and LogQL for logs"]}
    />
  );
}
