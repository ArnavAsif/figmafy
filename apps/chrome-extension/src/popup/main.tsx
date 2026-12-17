import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { takeCaptureLaunch } from './captureWindow.js';
import './styles.css';

const rootEl = document.getElementById('root');
if (rootEl) {
  void takeCaptureLaunch().then(launch => createRoot(rootEl).render(
    <StrictMode>
      <App launch={launch} />
    </StrictMode>,
  ));
}
