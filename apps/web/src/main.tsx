import React from 'react';
import { createRoot } from 'react-dom/client';
import { uiFromSearch } from './uiChoice';

const root = createRoot(document.getElementById('root')!);

if (uiFromSearch(window.location.search) === 'classic') {
  void Promise.all([import('./App'), import('./styles.css')]).then(([{ App }]) =>
    root.render(<React.StrictMode><App /></React.StrictMode>));
} else {
  void Promise.all([import('./argo/ArgoApp'), import('./argo/argo.css')]).then(([{ ArgoApp }]) =>
    root.render(<React.StrictMode><ArgoApp /></React.StrictMode>));
}
