import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/layers.css';
import './styles/tokens.css';
import './styles/reset.css';
import './styles/utilities.css';
import { ThemeProvider } from './styles/ThemeContext.js';
import { AuthProvider } from './auth/AuthContext.js';
import { ToastProvider } from './components/primitives/ToastRegion.js';
import { App } from './App.js';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root mount element #root not found.');
}

createRoot(rootElement).render(
  <StrictMode>
    <ThemeProvider>
      <AuthProvider>
        <ToastProvider>
          <App />
        </ToastProvider>
      </AuthProvider>
    </ThemeProvider>
  </StrictMode>
);
