import { Route, Routes, useSearchParams } from 'react-router';
import { RequireRole } from '../../components/data';
import NotFound from '../NotFound';
import { isTab } from './common';
import { DestinationsTab } from './Destinations';
import { OverviewTab } from './Overview';
import { PipelineEditorPage } from './PipelineEditor';
import { PipelinesTab } from './PipelineList';
import { QuotasTab } from './Quotas';
import { RehydrationTab } from './Rehydration';

/** /pipelines?tab=…: one page per tab, so links and the back button keep the tab. */
function PipelinesHome() {
  const [params] = useSearchParams();
  const tab = params.get('tab');
  switch (isTab(tab) ? tab : 'overview') {
    case 'pipelines':
      return <PipelinesTab />;
    case 'quotas':
      return <QuotasTab />;
    case 'destinations':
      return <DestinationsTab />;
    case 'rehydration':
      return <RehydrationTab />;
    default:
      return <OverviewTab />;
  }
}

/** Routes under /pipelines. Owned by the pipelines area. */
export default function PipelinesPage() {
  return (
    <Routes>
      <Route index element={<PipelinesHome />} />
      <Route path="new" element={<RequireRole role="admin" to="create pipelines"><PipelineEditorPage /></RequireRole>} />
      <Route path=":id" element={<PipelineEditorPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
