import { hydrateRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { initTheme } from './components/command/theme';
import Site from './pages/site/Site';
import './index.css';

initTheme();
hydrateRoot(
  document.getElementById('root')!,
  <BrowserRouter>
    <Site />
  </BrowserRouter>,
);
