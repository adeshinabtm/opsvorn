import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import ChatPage from './ChatPage';
import { DocumentPage, DocumentsPage } from './Documents';
import { InvestigationPage, InvestigationsPage } from './Investigations';
import { PromptsPage } from './Prompts';

// Admin and reporting screens are visited rarely: keep them (and the chart library) out of the chat chunk.
const UsagePage = lazy(() => import('./Usage').then((m) => ({ default: m.UsagePage })));
const McpPage = lazy(() => import('./Mcp').then((m) => ({ default: m.McpPage })));
const SettingsPage = lazy(() => import('./Settings').then((m) => ({ default: m.SettingsPage })));
const EvalsPage = lazy(() => import('./Evals').then((m) => ({ default: m.EvalsPage })));

/** Routes under /assistant. Owned by the ai area. */
export default function AssistantSection() {
  return (
    <Routes>
      {/* One ChatPage instance for /assistant and /assistant/c/:id, so a new conversation keeps streaming when its URL changes. */}
      <Route element={<ChatPage />}>
        <Route index element={null} />
        <Route path="c/:id" element={null} />
      </Route>
      <Route path="investigations" element={<InvestigationsPage />} />
      <Route path="investigations/:id" element={<InvestigationPage />} />
      <Route path="documents" element={<DocumentsPage />} />
      <Route path="documents/:id" element={<DocumentPage />} />
      <Route path="prompts" element={<PromptsPage />} />
      <Route path="usage" element={<UsagePage />} />
      <Route path="mcp" element={<McpPage />} />
      <Route path="settings" element={<SettingsPage />} />
      <Route path="evals" element={<EvalsPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
