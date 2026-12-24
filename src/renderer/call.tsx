import React from 'react';
import { createRoot } from 'react-dom/client';
import { CallApp } from './call/CallApp';
import './styles/app.css';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <CallApp />
    </React.StrictMode>
  );
}
