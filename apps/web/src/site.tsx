import { hydrateRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { initTheme } from './components/command/theme';
import Landing from './pages/Landing';
import './index.css';

initTheme();
hydrateRoot(
  document.getElementById('root')!,
  <BrowserRouter>
    <Landing access="public" />
  </BrowserRouter>,
);
