import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Catalog from './Catalog';
import Changes from './Changes';
import Diagrams, { DiagramEditor } from './Diagrams';
import MapPage from './MapPage';
import Rules from './Rules';
import Sources from './Sources';

/** Routes under /cloud-map. Owned by the cloudmap area. */
export default function CloudMapSection() {
  return (
    <Routes>
      <Route index element={<MapPage />} />
      <Route path="catalog" element={<Catalog />} />
      <Route path="changes" element={<Changes />} />
      <Route path="rules" element={<Rules />} />
      <Route path="diagrams" element={<Diagrams />} />
      <Route path="diagrams/:id" element={<DiagramEditor />} />
      <Route path="sources" element={<Sources />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
