import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Changes from './Changes';
import Detail from './Detail';
import Domains from './Domains';
import Inventory from './Inventory';
import Settings from './Settings';
import Transparency from './Transparency';

/** Routes under /certificates. Owned by the certs area. */
export default function CertificatesSection() {
  return (
    <Routes>
      <Route index element={<Inventory />} />
      <Route path="domains" element={<Domains />} />
      <Route path="transparency" element={<Transparency />} />
      <Route path="changes" element={<Changes />} />
      <Route path="settings" element={<Settings />} />
      <Route path=":id" element={<Detail />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
