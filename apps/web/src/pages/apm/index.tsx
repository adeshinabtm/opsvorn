import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Catalog from './Catalog';
import ErrorDetail from './ErrorDetail';
import Errors from './Errors';
import IngestionControl from './ingestion/IngestionControl';
import ResourcePage from './ResourcePage';
import ServiceMap from './ServiceMap';
import ServicePage from './ServicePage';
import TraceExplorer from './TraceExplorer';
import TraceView from './TraceView';

/** Routes under /apm. Owned by the apm area. */
export default function ApmSection() {
  return (
    <Routes>
      <Route index element={<Catalog />} />
      <Route path="services/:service" element={<ServicePage />} />
      <Route path="services/:service/resource" element={<ResourcePage />} />
      <Route path="traces" element={<TraceExplorer />} />
      <Route path="traces/:traceId" element={<TraceView />} />
      <Route path="map" element={<ServiceMap />} />
      <Route path="errors" element={<Errors />} />
      <Route path="errors/:id" element={<ErrorDetail />} />
      <Route path="ingestion" element={<IngestionControl />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
