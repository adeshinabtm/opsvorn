import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import { NotebookList } from './NotebookList';
import { NotebookPage } from './NotebookPage';

/** Routes under /notebooks. Owned by the notebooks area. */
export default function NotebooksSection() {
  return (
    <Routes>
      <Route index element={<NotebookList />} />
      <Route path=":id" element={<NotebookPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
