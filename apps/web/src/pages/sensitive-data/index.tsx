import { Route, Routes, useSearchParams } from 'react-router';
import NotFound from '../NotFound';
import { isSdsTab } from './common';
import { FindingsTab } from './Findings';
import { LibraryTab } from './Library';
import { RuleEditorPage } from './RuleEditor';
import { RulesTab } from './Rules';
import { ScannerTab } from './Scanner';

/** /sensitive-data?tab=…: one page per tab, so links and the back button keep the tab. */
function SensitiveDataHome() {
  const [params] = useSearchParams();
  const tab = params.get('tab');
  switch (isSdsTab(tab) ? tab : 'rules') {
    case 'library':
      return <LibraryTab />;
    case 'scanner':
      return <ScannerTab />;
    case 'findings':
      return <FindingsTab />;
    default:
      return <RulesTab />;
  }
}

/** Routes under /sensitive-data. Owned by the pipelines area. */
export default function SensitiveDataPage() {
  return (
    <Routes>
      <Route index element={<SensitiveDataHome />} />
      <Route path="rules/new" element={<RuleEditorPage />} />
      <Route path="rules/:id" element={<RuleEditorPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
