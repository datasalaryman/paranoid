import type { ApprovalDecision, ApprovalDetails } from '@/extension/shared/messages';

export interface ApprovalResult {
    decision: ApprovalDecision;
    signatures?: string[];
}

type PendingApproval = {
    details: ApprovalDetails;
    resolve: (result: ApprovalResult) => void;
    refreshBlockhash?: () => Promise<Partial<Omit<ApprovalDetails, 'id'>>>;
    refreshInFlight?: Promise<ApprovalDetails>;
};

const pendingApprovals = new Map<string, PendingApproval>();
const approvalWindows = new Map<number, string>();

export function handleApprovalWindowRemoved(windowId: number): void {
    const id = approvalWindows.get(windowId);
    if (!id) return;
    approvalWindows.delete(windowId);
    const pending = pendingApprovals.get(id);
    if (pending) {
        pendingApprovals.delete(id);
        pending.resolve({ decision: 'cancel' });
    }
}

export function getPendingApproval(id: string): ApprovalDetails | null {
    return pendingApprovals.get(id)?.details || null;
}

export async function requireApproval(origin: string, title: string, lines: string[]): Promise<void> {
    if ((await requestApproval({ origin, title, lines })) !== 'approve') {
        throw new Error('User rejected the request');
    }
}

export async function requestApproval(
    details: Omit<ApprovalDetails, 'id'>,
    refreshBlockhash?: PendingApproval['refreshBlockhash']
): Promise<ApprovalDecision> {
    const { decision } = await requestApprovalWithResult(details, refreshBlockhash);
    return decision;
}

export async function requestApprovalWithResult(
    details: Omit<ApprovalDetails, 'id'>,
    refreshBlockhash?: PendingApproval['refreshBlockhash']
): Promise<ApprovalResult> {
    const id = crypto.randomUUID();
    const result = new Promise<ApprovalResult>((resolve) => {
        pendingApprovals.set(id, { details: { ...details, id }, resolve, refreshBlockhash });
    });
    const approvalWindow = await chrome.windows.create({
        url: chrome.runtime.getURL(`approval.html?id=${encodeURIComponent(id)}`),
        type: details.hardwareSigner ? 'normal' : 'popup',
        width: details.hardwareSigner ? 480 : 420,
        height: details.hardwareSigner ? 680 : 560,
        focused: true,
    });
    if (approvalWindow.id !== undefined) approvalWindows.set(approvalWindow.id, id);
    return result;
}

export async function refreshPendingApprovalBlockhash(id: unknown): Promise<ApprovalDetails> {
    if (typeof id !== 'string' || !id) throw new Error('Approval request is required');
    const pending = pendingApprovals.get(id);
    if (!pending) throw new Error('This request expired');
    if (!pending.refreshBlockhash) throw new Error('Blockhash refresh is unavailable for this request');
    if (pending.refreshInFlight) return pending.refreshInFlight;

    const refresh = pending
        .refreshBlockhash()
        .then((details) => {
            if (pendingApprovals.get(id) !== pending) throw new Error('This request expired');
            pending.details = { ...pending.details, ...details, id };
            return pending.details;
        })
        .finally(() => {
            if (pending.refreshInFlight === refresh) pending.refreshInFlight = undefined;
        });
    pending.refreshInFlight = refresh;
    return refresh;
}

export async function resolvePendingApproval(
    id: unknown,
    decision: ApprovalDecision,
    signatures?: unknown
): Promise<void> {
    if (typeof id !== 'string' || !id) return;
    const pending = pendingApprovals.get(id);
    if (!pending) return;
    if (pending.refreshInFlight) await pending.refreshInFlight;
    if (pendingApprovals.get(id) !== pending) return;
    pendingApprovals.delete(id);
    const validSignatures =
        Array.isArray(signatures) && signatures.every((item): item is string => typeof item === 'string')
            ? signatures
            : undefined;
    pending.resolve({
        decision,
        ...(validSignatures ? { signatures: validSignatures } : {}),
    });
}
