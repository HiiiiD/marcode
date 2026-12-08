import { createRoot } from 'react-dom/client';
import { installContextMenuPolicy } from '../webview/lib/context-menu';
import { HistoryApp } from './history-app';
import { StoreProvider } from './store';

installContextMenuPolicy();
const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StoreProvider>
      <HistoryApp />
    </StoreProvider>,
  );
}
