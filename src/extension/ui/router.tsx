import { Outlet, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { ErrorView } from '@/extension/ui/components/blocks/error-view';
import { ToastNotification } from '@/extension/ui/components/ui/toast';
import { ApprovalPage } from '@/extension/ui/pages/approval/approval-page';
import { LedgerPage } from '@/extension/ui/pages/hardware/ledger-page';
import { UnruggablePage } from '@/extension/ui/pages/hardware/unruggable-page';
import { AddKeypairPage } from '@/extension/ui/pages/keypairs/add-keypair-page';
import { GenerateKeypairPage } from '@/extension/ui/pages/keypairs/generate-keypair-page';
import { GenerateTypedSignerPage } from '@/extension/ui/pages/keypairs/generate-typed-signer-page';
import { KeypairFilePage } from '@/extension/ui/pages/keypairs/keypair-file-page';
import { RenameKeypairPage } from '@/extension/ui/pages/keypairs/rename-keypair-page';
import { SeedPhrasePage } from '@/extension/ui/pages/keypairs/seed-phrase-page';
import { CreatePasswordPage } from '@/extension/ui/pages/onboarding/create-password-page';
import { UnlockPage } from '@/extension/ui/pages/onboarding/unlock-page';
import { WelcomePage } from '@/extension/ui/pages/onboarding/welcome-page';
import { AddRpcPage } from '@/extension/ui/pages/rpcs/add-rpc-page';
import { CustomRpcPage } from '@/extension/ui/pages/rpcs/custom-rpc-page';
import { RpcSettingsPage } from '@/extension/ui/pages/rpcs/rpc-settings-page';
import { SavedTransactionDetailPage } from '@/extension/ui/pages/saved-transactions/saved-transaction-detail-page';
import { SavedTransactionsPage } from '@/extension/ui/pages/saved-transactions/saved-transactions-page';
import { TransactionHistoryDetailPage } from '@/extension/ui/pages/transaction-history/transaction-history-detail-page';
import { TransactionHistoryPageView } from '@/extension/ui/pages/transaction-history/transaction-history-page';
import { SendSolPage } from '@/extension/ui/pages/wallet/send-sol-page';
import { StakeSolPage } from '@/extension/ui/pages/wallet/stake-sol-page';
import { WalletPage } from '@/extension/ui/pages/wallet/wallet-page';

const backgroundKeepaliveIntervalMs = 20_000;

function WalletRoot() {
    useEffect(() => {
        const reportActivity = () => {
            void chrome.runtime.sendMessage({ type: 'wallet:activity' }).catch(() => undefined);
        };
        const keepBackgroundAlive = () => {
            void chrome.runtime.sendMessage({ type: 'wallet:keepalive' }).catch(() => undefined);
        };
        const keepalive = setInterval(keepBackgroundAlive, backgroundKeepaliveIntervalMs);

        window.addEventListener('pointerdown', reportActivity);
        window.addEventListener('keydown', reportActivity);
        return () => {
            window.removeEventListener('pointerdown', reportActivity);
            window.removeEventListener('keydown', reportActivity);
            clearInterval(keepalive);
        };
    }, []);

    return (
        <>
            <Outlet />
            <ToastNotification />
        </>
    );
}

const rootRoute = createRootRoute({
    component: WalletRoot,
    notFoundComponent: () => <ErrorView message="This wallet page does not exist." />,
});

const popupRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: WelcomePage,
});

const walletRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/wallet',
    component: WalletPage,
});

const createPasswordRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/create-password',
    component: CreatePasswordPage,
});

const unlockRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/unlock',
    component: UnlockPage,
});

const addKeypairRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/add-keypair',
    component: AddKeypairPage,
});

const generateKeypairRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/add-keypair/generate',
    component: GenerateKeypairPage,
});

const generateTypedSignerRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/add-keypair/typed-signer',
    component: GenerateTypedSignerPage,
});

const seedPhraseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/add-keypair/seed-phrase',
    component: SeedPhrasePage,
});

const keypairFileRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/add-keypair/file',
    component: KeypairFilePage,
});

const renameKeypairRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/keypairs/$keypairName/rename',
    component: function RenameKeypairRoute() {
        const { keypairName } = renameKeypairRoute.useParams();
        return <RenameKeypairPage keypairName={keypairName} />;
    },
});

const addRpcRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/add-rpc',
    component: AddRpcPage,
});

const customRpcRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/add-rpc/custom',
    component: CustomRpcPage,
});

const rpcSettingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/rpcs/$rpcId/settings',
    component: function RpcSettingsRoute() {
        const { rpcId } = rpcSettingsRoute.useParams();
        return <RpcSettingsPage rpcId={rpcId} />;
    },
});

const hardwareUnruggableRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/hardware/unruggable',
    validateSearch: (search: Record<string, unknown>) => ({
        mode: search.mode === 'verify' ? ('verify' as const) : ('connect' as const),
        address: typeof search.address === 'string' && search.address ? search.address : undefined,
        deviceMac: typeof search.deviceMac === 'string' && search.deviceMac ? search.deviceMac : undefined,
    }),
    component: function HardwareUnruggableRoute() {
        const { mode, address, deviceMac } = hardwareUnruggableRoute.useSearch();
        return <UnruggablePage mode={mode} expectedAddress={address} expectedDeviceMac={deviceMac} />;
    },
});

const hardwareLedgerRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/hardware/ledger',
    validateSearch: (search: Record<string, unknown>) => ({
        mode: search.mode === 'verify' ? ('verify' as const) : ('connect' as const),
        address: typeof search.address === 'string' && search.address ? search.address : undefined,
        derivationPath:
            typeof search.derivationPath === 'string' && search.derivationPath ? search.derivationPath : undefined,
    }),
    component: function HardwareLedgerRoute() {
        const { mode, address, derivationPath } = hardwareLedgerRoute.useSearch();
        return <LedgerPage mode={mode} expectedAddress={address} expectedDerivationPath={derivationPath} />;
    },
});

const approvalRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/approval',
    validateSearch: (search: Record<string, unknown>) => ({
        id: typeof search.id === 'string' ? search.id : '',
    }),
    component: function ApprovalRoute() {
        const { id } = approvalRoute.useSearch();
        return <ApprovalPage id={id} />;
    },
});

const sendSolRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/send-sol',
    component: SendSolPage,
});

const stakeSolRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/stake-sol',
    component: StakeSolPage,
});

const savedTransactionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/saved-transactions',
    component: SavedTransactionsPage,
});

const savedTransactionRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/saved-transactions/$transactionId',
    component: function SavedTransactionRoute() {
        const { transactionId } = savedTransactionRoute.useParams();
        return <SavedTransactionDetailPage transactionId={transactionId} />;
    },
});

const transactionHistoryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/transaction-history',
    component: TransactionHistoryPageView,
});

const transactionHistoryDetailsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/transaction-history/$signature',
    component: function TransactionHistoryDetailsRoute() {
        const { signature } = transactionHistoryDetailsRoute.useParams();
        return <TransactionHistoryDetailPage signature={signature} />;
    },
});

const routeTree = rootRoute.addChildren([
    popupRoute,
    walletRoute,
    createPasswordRoute,
    unlockRoute,
    addKeypairRoute,
    generateKeypairRoute,
    generateTypedSignerRoute,
    seedPhraseRoute,
    keypairFileRoute,
    renameKeypairRoute,
    addRpcRoute,
    customRpcRoute,
    rpcSettingsRoute,
    hardwareUnruggableRoute,
    hardwareLedgerRoute,
    approvalRoute,
    sendSolRoute,
    stakeSolRoute,
    savedTransactionsRoute,
    savedTransactionRoute,
    transactionHistoryRoute,
    transactionHistoryDetailsRoute,
]);

export function createExtensionRouter(initialPath: string) {
    return createRouter({
        routeTree,
        history: createMemoryHistory({ initialEntries: [initialPath] }),
    });
}
