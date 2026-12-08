import { createRoot } from 'react-dom/client';
import { installContextMenuPolicy } from './lib/context-menu';
import { App } from './app';
import { StoreProvider } from './store';

installContextMenuPolicy();
const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StoreProvider>
      <App />
    </StoreProvider>,
  );
}
