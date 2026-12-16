// Linux may return focus to the browser instead of the toolbar popup after a native file dialog.
// Hand the File to the worker synchronously, before awaiting file.text() in the popup.
let windowId: number | undefined;
let resumedFile: File | undefined;

export async function prepareFileSelection(unlocked: boolean): Promise<boolean> {
    if (!navigator.platform.startsWith('Linux')) return false;
    const current = await chrome.windows.getCurrent();
    windowId = current.id;
    if (windowId === undefined || !unlocked) return false;
    const file = await chrome.runtime.sendMessage({ type: 'wallet:resume-file', windowId });
    if (!(file instanceof File)) return false;
    resumedFile = file;
    return true;
}

export function takeResumedFile() {
    const file = resumedFile;
    resumedFile = undefined;
    return file;
}

export function rememberFileSelection(file: File) {
    if (windowId === undefined) return;
    void chrome.runtime.sendMessage({ type: 'wallet:file-selected', windowId, file }).catch(() => undefined);
}
