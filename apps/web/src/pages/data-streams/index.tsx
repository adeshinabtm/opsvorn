import { Navigate, Route, Routes, useParams, useSearchParams } from 'react-router';
import NotFound from '../NotFound';
import DataStreamsMap from './Map';
import Monitors from './Monitors';
import PathwayDetailPage from './PathwayDetail';
import Pathways from './Pathways';
import QueueDetailPage from './QueueDetail';
import Queues from './Queues';
import ServiceView from './ServiceView';
import Setup from './Setup';

/** The map, or one service's streams when ?service= is set (so filters and the time range stay in the URL). */
function Home() {
  const [params] = useSearchParams();
  const service = params.get('service');
  return service ? <ServiceView service={service} /> : <DataStreamsMap />;
}

function ServiceRedirect() {
  const { service = '' } = useParams();
  const [params] = useSearchParams();
  const next = new URLSearchParams(params);
  next.set('service', service);
  return <Navigate replace to={`/data-streams?${next.toString()}`} />;
}

/** Routes under /data-streams. Owned by the dsm area. */
export default function DataStreamsSection() {
  return (
    <Routes>
      <Route index element={<Home />} />
      <Route path="services/:service" element={<ServiceRedirect />} />
      <Route path="pathways" element={<Pathways />} />
      <Route path="pathways/:hash" element={<PathwayDetailPage />} />
      <Route path="queues" element={<Queues />} />
      <Route path="queues/:system/*" element={<QueueDetailPage />} />
      <Route path="monitors" element={<Monitors />} />
      <Route path="setup" element={<Setup />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
