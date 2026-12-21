import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Explorer from './Explorer';
import Interaction from './Interaction';
import Models from './Models';
import Overview from './Overview';
import { SessionDetail, SessionList } from './Sessions';
import Settings from './Settings';
import SetupPage from './Setup';
import Templates from './Templates';

/** Routes under /llm. Owned by the llm area. */
export default function LlmSection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="interactions" element={<Explorer />} />
      <Route path="interactions/:traceId" element={<Interaction />} />
      <Route path="sessions" element={<SessionList />} />
      <Route path="sessions/:sessionId" element={<SessionDetail />} />
      <Route path="templates" element={<Templates />} />
      <Route path="models" element={<Models />} />
      <Route path="settings" element={<Settings />} />
      <Route path="setup" element={<SetupPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
