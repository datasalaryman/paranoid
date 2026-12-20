import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ExtensionApp } from '@/extension/ui/app';
import '@/extension/ui/wallet.css';

createRoot(document.querySelector('#root')!).render(
    <StrictMode>
        <ExtensionApp initialPath={`/approval${location.search}`} />
    </StrictMode>
);
