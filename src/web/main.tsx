import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App.tsx';
import { applyAppearance, readAppearance } from './appearance.ts';
import './styles.css';

// Before the first paint, so the page does not flash the other colours.
applyAppearance(readAppearance());

const root = document.querySelector('#root');
if (!root) {
  throw new Error('Missing #root element');
}
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
