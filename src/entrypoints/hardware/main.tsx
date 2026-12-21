import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ExtensionApp } from '@/extension/ui/app';
import '@/extension/ui/wallet.css';

const device = new URLSearchParams(location.search).get('device');
const initialBasePath = device === 'ledger' ? '/hardware/ledger' : '/hardware/unruggable';

createRoot(document.querySelector('#root')!).render(
    <StrictMode>
        <ExtensionApp initialPath={`${initialBasePath}${location.search}`} />
    </StrictMode>
);
