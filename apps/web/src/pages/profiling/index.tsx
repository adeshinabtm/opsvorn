import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Compare from './Compare';
import Explorer from './Explorer';
import ProfileList from './ProfileList';

/** Routes under /profiling. Owned by the profiling area. */
export default function ProfilingSection() {
  return (
    <Routes>
      <Route index element={<Explorer />} />
      <Route path="compare" element={<Compare />} />
      <Route path="profiles" element={<ProfileList />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
