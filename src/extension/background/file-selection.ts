export function createFileSelectionStore() {
    const fileSelections = new Map<number, File>();

    return {
        resume(windowId: number): File | null {
            const selection = fileSelections.get(windowId);
            fileSelections.delete(windowId);
            return selection ?? null;
        },
        remember(windowId: number, file: unknown): void {
            if (!(file instanceof File)) return;
            fileSelections.set(windowId, file);
            // Give the native chooser time to return focus. Only reopen if this popup disappeared.
            setTimeout(async () => {
                if (fileSelections.get(windowId) !== file) return;
                const contexts = await chrome.runtime
                    .getContexts({ contextTypes: [chrome.runtime.ContextType.POPUP] })
                    .catch(() => null);
                if (fileSelections.get(windowId) !== file) return;
                if (!contexts || contexts.length) {
                    fileSelections.delete(windowId);
                    return;
                }
                void chrome.action.openPopup({ windowId }).catch(() => undefined);
            }, 250);
            setTimeout(() => {
                if (fileSelections.get(windowId) === file) fileSelections.delete(windowId);
            }, 5000);
        },
    };
}
