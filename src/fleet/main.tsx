import { createRoot } from 'react-dom/client';
import { installContextMenuPolicy } from '../webview/lib/context-menu';
import { FleetApp } from './fleet-app';
import { StoreProvider } from '../webview/store';

installContextMenuPolicy();
const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StoreProvider>
      <FleetApp />
    </StoreProvider>,
  );
}
