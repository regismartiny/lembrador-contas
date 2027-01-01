import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { disablePwaZoom } from './lib/pwaInteraction';
import './index.css';

disablePwaZoom();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
