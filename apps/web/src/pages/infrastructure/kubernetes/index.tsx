import { Navigate, Route, Routes, useLocation } from 'react-router';
import { K8S_ROUTE_END } from '@shared/kubernetes';
import NotFound from '../../NotFound';
import { Explorer } from './Explorer';
import { ObjectPage } from './ObjectPage';
import { Overview } from './Overview';
import { PodMap } from './PodMap';

function ExploreIndex() {
  const { search } = useLocation();
  return <Navigate to={`/infrastructure/kubernetes/explore/pods${search}`} replace />;
}

/** Routes under /infrastructure/kubernetes. */
export default function KubernetesSection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="explore" element={<ExploreIndex />} />
      <Route path="explore/:resource" element={<Explorer />} />
      <Route path="map" element={<PodMap />} />
      <Route path=":cluster/:resource/:namespace/:name" element={<ObjectPage />} />
      <Route path={`:cluster/:resource/:namespace/:name/${K8S_ROUTE_END}`} element={<ObjectPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
