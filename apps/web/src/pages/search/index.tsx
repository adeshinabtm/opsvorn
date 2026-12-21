import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import SearchHelp from './Help';
import PersonPage from './Person';
import SearchHome from './SearchHome';

/** Routes under /search: results and personal navigation (tabs), search help and people. */
export default function SearchPage() {
  return (
    <Routes>
      <Route index element={<SearchHome />} />
      <Route path="help" element={<SearchHelp />} />
      <Route path="people/:id" element={<PersonPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
