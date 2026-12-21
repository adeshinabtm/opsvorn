import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import CreateServicePage from './CreateService';
import EntityPage from './Entity';
import Gaps from './Gaps';
import GitSources from './GitSources';
import ImportDefinitions from './Import';
import CatalogList from './List';
import Scorecards from './Scorecards';

/** Routes under /catalog. Owned by the catalog area. */
export default function CatalogSection() {
  return (
    <Routes>
      <Route index element={<CatalogList />} />
      <Route path="scorecards" element={<Scorecards />} />
      <Route path="gaps" element={<Gaps />} />
      <Route path="import" element={<ImportDefinitions />} />
      <Route path="git" element={<GitSources />} />
      <Route path="new" element={<CreateServicePage />} />
      <Route path=":kind/:name" element={<EntityPage />} />
      <Route path=":kind/:name/:tab" element={<EntityPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
