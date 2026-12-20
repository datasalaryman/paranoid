import type { ProviderRequest, ProviderResponse } from '@/extension/shared/messages';
import { errorMessage } from '@/extension/shared/runtime-messaging';

export function setupContent(): void {
    window.addEventListener('message', async (event: MessageEvent<ProviderRequest>) => {
        if (event.source !== window || event.data?.channel !== 'paranoid:page') return;

        let response: ProviderResponse;
        try {
            const result = await chrome.runtime.sendMessage({ type: 'provider-request', request: event.data });
            if (result?.__error) throw new Error(result.__error);
            response = { channel: 'paranoid:extension', id: event.data.id, result };
        } catch (error) {
            response = {
                channel: 'paranoid:extension',
                id: event.data.id,
                error: errorMessage(error),
            };
        }
        window.postMessage(response, '*');
    });
}
