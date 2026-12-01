import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './index.css';
import './theme';
import { recordVisit } from './tracking';

// Note where this visit came from (?ref= tag, referring site) before the app renders.
recordVisit();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
