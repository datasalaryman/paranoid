import { handleApprovalWindowRemoved } from '@/extension/background/approvals';
import { createMessageListener } from '@/extension/background/router';

export function setupBackground(): void {
    chrome.windows.onRemoved.addListener(handleApprovalWindowRemoved);
    chrome.runtime.onMessage.addListener(createMessageListener());
}
