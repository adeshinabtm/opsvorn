import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import PowerpackList from './PowerpackList';
import PowerpackPage from './PowerpackPage';

export default function PowerpacksSection() {
  return (
    <Routes>
      <Route index element={<PowerpackList />} />
      <Route path=":id" element={<PowerpackPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
