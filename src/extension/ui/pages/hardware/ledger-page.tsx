import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
    connectLedgerHidDevice,
    connectLedgerWithTransport,
    DEFAULT_LEDGER_DERIVATION_PATH,
    formatDerivationPathForScheme,
    isLedgerWebBluetoothSupported,
    isWebHidSupported,
    LEDGER_DERIVATION_SCHEMES,
    normalizeDerivationPath,
    requestLedgerBleDevice,
    requestLedgerHidDevice,
    tryAutoReconnectLedgerUsb,
    WebBluetoothLedgerTransport,
    type ConnectedLedgerSession,
    type LedgerAppConfig,
    type LedgerDerivationScheme,
    type LedgerDeviceModel,
} from '@/extension/hardware/ledger';
import type { VaultStatus } from '@/extension/shared/messages';
import { errorMessage, sendMessage } from '@/extension/shared/runtime-messaging';
import { WalletFrame } from '@/extension/ui/components/blocks/wallet-frame';
import {
    buttonClassName,
    errorClassName,
    inputClassName,
    labelClassName,
    panelClassName,
    secondaryButtonClassName,
} from '@/extension/ui/components/ui/styles';
import { showToast } from '@/extension/ui/components/ui/toast';

type DerivationChoice = LedgerDerivationScheme | 'custom';

export function LedgerPage({
    mode = 'connect',
    expectedAddress,
    expectedDerivationPath,
}: {
    mode?: 'connect' | 'verify';
    expectedAddress?: string;
    expectedDerivationPath?: string;
}) {
    const queryClient = useQueryClient();
    const sessionRef = useRef<ConnectedLedgerSession | null>(null);

    const [connected, setConnected] = useState(false);
    const [transportKind, setTransportKind] = useState<'usb' | 'ble' | null>(null);
    const [appConfig, setAppConfig] = useState<LedgerAppConfig | null>(null);
    const [deviceModel, setDeviceModel] = useState<LedgerDeviceModel | null>(null);
    const [derivationScheme, setDerivationScheme] = useState<DerivationChoice>('standard');
    const [accountIndex, setAccountIndex] = useState(0);
    const [customPath, setCustomPath] = useState(expectedDerivationPath ?? DEFAULT_LEDGER_DERIVATION_PATH);
    const [activePath, setActivePath] = useState(expectedDerivationPath ?? DEFAULT_LEDGER_DERIVATION_PATH);
    const [pubkey, setPubkey] = useState<string | null>(null);
    const [verifiedOnDevice, setVerifiedOnDevice] = useState(false);
    const [statusMessage, setStatusMessage] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [accountLabel, setAccountLabel] = useState('Ledger');
    const [labelTouched, setLabelTouched] = useState(false);
    const [addedSuccess, setAddedSuccess] = useState(false);

    // Vault unlock state (in case hardware.html was opened while vault is locked)
    const [vaultPassword, setVaultPassword] = useState('');
    const vaultStatus = useQuery({
        queryKey: ['vault-status'],
        queryFn: () => sendMessage<VaultStatus>({ type: 'wallet:vault-status' }),
    });
    const unlockVault = useMutation({
        mutationFn: (password: string) => sendMessage<boolean>({ type: 'wallet:unlock', password }),
        onSuccess: async () => {
            setVaultPassword('');
            await queryClient.invalidateQueries({ queryKey: ['vault-status'] });
        },
    });

    const addHardware = useMutation({
        mutationFn: (payload: {
            kind: 'ledger';
            address: string;
            label?: string;
            derivationPath?: string;
            deviceModel?: string;
            transport?: 'usb' | 'ble';
        }) => sendMessage({ type: 'wallet:add-hardware', ...payload }),
        onSuccess: async () => {
            setAddedSuccess(true);
            showToast('Ledger wallet added to Paranoid.', 'success');
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
        },
    });

    const detachSession = async () => {
        const current = sessionRef.current;
        sessionRef.current = null;
        setConnected(false);
        setTransportKind(null);
        setAppConfig(null);
        setDeviceModel(null);
        setPubkey(null);
        setVerifiedOnDevice(false);
        if (current) {
            await current.client.close().catch(() => undefined);
        }
    };

    const loadAddressForPath = async (session: ConnectedLedgerSession, path: string) => {
        const normalized = normalizeDerivationPath(path);
        const derived = await session.client.getAddress(normalized, { confirm: false });
        setActivePath(derived.derivationPath);
        setPubkey(derived.address);
        setVerifiedOnDevice(false);
        return derived;
    };

    const attachSession = async (session: ConnectedLedgerSession, initialPath: string) => {
        const derived = await loadAddressForPath(session, initialPath);
        sessionRef.current = session;
        setConnected(true);
        setTransportKind(session.transport.kind);
        setAppConfig(session.appConfig);
        setDeviceModel(session.deviceModel);
        if (!labelTouched) {
            setAccountLabel(session.deviceModel.name);
        }
        setError('');
        setStatusMessage('');
        session.client.onDisconnect((reason) => {
            if (sessionRef.current === session) {
                sessionRef.current = null;
                setConnected(false);
                setTransportKind(null);
                setAppConfig(null);
                setDeviceModel(null);
                setPubkey(null);
                setVerifiedOnDevice(false);
                setBusy(false);
                setStatusMessage('');
                if (reason) setError(reason);
            }
        });
        return derived;
    };

    useEffect(() => {
        let cancelled = false;
        const initialPath = expectedDerivationPath ?? DEFAULT_LEDGER_DERIVATION_PATH;
        const autoConnect = async () => {
            if (!isWebHidSupported()) return;
            setBusy(true);
            setStatusMessage('Checking for previously authorized Ledger USB device...');
            try {
                const session = await tryAutoReconnectLedgerUsb({
                    expectedAddress,
                    derivationPath: initialPath,
                });
                if (cancelled) {
                    if (session) await session.client.close().catch(() => undefined);
                    return;
                }
                if (session) {
                    await attachSession(session, initialPath);
                } else {
                    setStatusMessage('');
                }
            } catch {
                if (!cancelled) setStatusMessage('');
            } finally {
                if (!cancelled) setBusy(false);
            }
        };
        void autoConnect();
        return () => {
            cancelled = true;
            const current = sessionRef.current;
            sessionRef.current = null;
            if (current) void current.client.close().catch(() => undefined);
        };
    }, [expectedAddress, expectedDerivationPath]);

    const handleConnectUsb = async () => {
        setError('');
        setAddedSuccess(false);
        setBusy(true);
        setStatusMessage('Select your Ledger USB device...');
        try {
            // Invoke WebHID requestDevice synchronously before any await so user activation is preserved.
            const device = await requestLedgerHidDevice();
            setStatusMessage('Opening Ledger USB connection and querying Solana app...');
            await detachSession();
            const session = await connectLedgerHidDevice(device);
            await attachSession(session, activePath);
        } catch (err) {
            setError(errorMessage(err));
            setStatusMessage('');
        } finally {
            setBusy(false);
        }
    };

    const handleConnectBle = async () => {
        setError('');
        setAddedSuccess(false);
        setBusy(true);
        setStatusMessage('Select your Ledger Bluetooth device (Nano X, Stax, Flex, or Nano Gen 5)...');
        try {
            // Invoke Web Bluetooth requestDevice synchronously before any await so user activation is preserved.
            const device = await requestLedgerBleDevice();
            setStatusMessage('Connecting over Bluetooth GATT and querying Solana app...');
            await detachSession();
            const session = await connectLedgerWithTransport(new WebBluetoothLedgerTransport(device));
            await attachSession(session, activePath);
        } catch (err) {
            setError(errorMessage(err));
            setStatusMessage('');
        } finally {
            setBusy(false);
        }
    };

    const derivePath = async (nextPath: string, nextIndex?: number) => {
        const current = sessionRef.current;
        if (!current) return;
        setError('');
        setAddedSuccess(false);
        setBusy(true);
        setStatusMessage(`Reading Solana address at ${nextPath}...`);
        try {
            await loadAddressForPath(current, nextPath);
            if (!labelTouched && deviceModel) {
                const indexSuffix = nextIndex && nextIndex > 0 ? ` #${nextIndex}` : '';
                setAccountLabel(`${deviceModel.name}${indexSuffix}`.slice(0, 40));
            }
            setStatusMessage('');
        } catch (err) {
            setError(errorMessage(err));
            setStatusMessage('');
        } finally {
            setBusy(false);
        }
    };

    const handleSchemeChange = (nextScheme: DerivationChoice) => {
        setDerivationScheme(nextScheme);
        if (nextScheme === 'custom') {
            setCustomPath(activePath);
            return;
        }
        const nextIndex = nextScheme === 'root' ? 0 : accountIndex;
        if (nextScheme === 'root') setAccountIndex(0);
        const nextPath = formatDerivationPathForScheme(nextScheme, nextIndex);
        void derivePath(nextPath, nextIndex);
    };

    const handleAccountIndexChange = (nextIndex: number) => {
        if (nextIndex < 0 || derivationScheme === 'custom' || derivationScheme === 'root') return;
        setAccountIndex(nextIndex);
        const nextPath = formatDerivationPathForScheme(derivationScheme, nextIndex);
        void derivePath(nextPath, nextIndex);
    };

    const handleLoadCustomPath = () => {
        void derivePath(customPath);
    };

    const handleVerifyOnDevice = async () => {
        const current = sessionRef.current;
        if (!current) return;
        setError('');
        setBusy(true);
        setStatusMessage('Confirm the Solana address shown on your Ledger screen...');
        try {
            const verified = await current.client.getAddress(activePath, { confirm: true });
            setPubkey(verified.address);
            setVerifiedOnDevice(true);
            setStatusMessage('Address confirmed on your Ledger device.');
        } catch (err) {
            setError(errorMessage(err));
            setStatusMessage('');
        } finally {
            setBusy(false);
        }
    };

    const handleAddAccount = () => {
        if (!pubkey) return;
        addHardware.mutate({
            kind: 'ledger',
            address: pubkey,
            label: accountLabel.trim() || deviceModel?.name || 'Ledger',
            derivationPath: activePath,
            deviceModel: deviceModel?.name,
            transport: transportKind ?? 'usb',
        });
    };

    const addressMatchesExpected = !expectedAddress || (pubkey !== null && pubkey === expectedAddress);
    const hidSupported = isWebHidSupported();
    const bleSupported = isLedgerWebBluetoothSupported();

    return (
        <WalletFrame eyebrow={mode === 'verify' ? 'PARANOID / VERIFY LEDGER' : 'PARANOID / CONNECT LEDGER'}>
            <h1 className="mt-2 mb-2 text-2xl leading-[1.15] font-bold">
                {mode === 'verify' ? 'Verify Ledger Address' : 'Ledger Hardware Wallet'}
            </h1>
            <p className="mb-4 text-sm leading-normal text-[#b7c8ba]">
                {mode === 'verify'
                    ? 'Unlock your Ledger, open the Solana app, and verify your active wallet address directly on the device screen.'
                    : 'Unlock your Ledger, open the Solana app, and connect over USB or Bluetooth. Private keys never leave the device.'}
            </p>

            {vaultStatus.data && !vaultStatus.data.unlocked && (
                <div className={panelClassName}>
                    <p className="mt-0 mb-2 text-xs font-semibold text-[#ffce73]">
                        {vaultStatus.data.configured
                            ? 'Paranoid vault is locked. Unlock it before saving your Ledger account.'
                            : 'Open the Paranoid toolbar popup to create a vault password first.'}
                    </p>
                    {vaultStatus.data.configured && (
                        <form
                            className="grid gap-2"
                            onSubmit={(event) => {
                                event.preventDefault();
                                unlockVault.mutate(vaultPassword);
                            }}
                        >
                            <input
                                className={inputClassName}
                                type="password"
                                placeholder="Paranoid vault password"
                                value={vaultPassword}
                                onChange={(event) => setVaultPassword(event.target.value)}
                                disabled={unlockVault.isPending}
                            />
                            {unlockVault.isError && (
                                <p className={errorClassName}>{errorMessage(unlockVault.error)}</p>
                            )}
                            <button
                                className={buttonClassName}
                                type="submit"
                                disabled={!vaultPassword || unlockVault.isPending}
                            >
                                {unlockVault.isPending ? 'Unlocking...' : 'Unlock Paranoid'}
                            </button>
                        </form>
                    )}
                </div>
            )}

            {!connected ? (
                <div className="grid gap-2.5">
                    {hidSupported && (
                        <button
                            className={buttonClassName}
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConnectUsb()}
                        >
                            {busy ? 'Connecting...' : 'Connect via USB (Recommended)'}
                        </button>
                    )}
                    {bleSupported && (
                        <button
                            className={secondaryButtonClassName}
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConnectBle()}
                        >
                            Connect via Bluetooth (BLE)
                        </button>
                    )}
                    {!hidSupported && !bleSupported && (
                        <p className={errorClassName}>
                            Neither WebHID nor Web Bluetooth is available in this browser. Use Chrome or Chromium.
                        </p>
                    )}
                    <p className="m-0 text-xs leading-relaxed text-[#829486]">
                        Close Ledger Live if it is open, unlock your Ledger, and open the Solana app before connecting.
                        Bluetooth is supported on Ledger Nano X, Stax, Flex, and Nano Gen 5.
                    </p>
                </div>
            ) : (
                <div className="grid gap-3">
                    <div className={panelClassName}>
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold tracking-[0.1em] text-[#68f58a] uppercase">
                                Connected via {transportKind === 'ble' ? 'Bluetooth (BLE)' : 'USB HID'}
                            </span>
                            <button
                                className="cursor-pointer rounded border border-[#36433a] bg-[#202722] px-2.5 py-1 text-xs text-[#e7f7e9] hover:border-[#68f58a]"
                                type="button"
                                disabled={busy}
                                onClick={() => void detachSession()}
                            >
                                Disconnect
                            </button>
                        </div>
                        <dl className="mt-3 mb-0 grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
                            <dt className="text-[#829486]">Device</dt>
                            <dd className="m-0 font-mono text-[#e7f7e9]">{deviceModel?.name ?? 'Ledger'}</dd>
                            {appConfig && (
                                <>
                                    <dt className="text-[#829486]">Solana App</dt>
                                    <dd className="m-0 font-mono text-[#e7f7e9]">v{appConfig.version}</dd>
                                    <dt className="text-[#829486]">Blind signing</dt>
                                    <dd className="m-0 font-mono text-[#e7f7e9]">
                                        {appConfig.blindSigningEnabled ? 'Enabled' : 'Disabled'}
                                    </dd>
                                </>
                            )}
                            <dt className="text-[#829486]">Derivation path</dt>
                            <dd className="m-0 font-mono text-[#e7f7e9]">{activePath}</dd>
                        </dl>
                    </div>

                    {mode === 'connect' && (
                        <div className={panelClassName}>
                            <p className="mt-0 mb-2 text-[11px] font-semibold tracking-[0.12em] text-[#68f58a] uppercase">
                                Derivation Path & Account
                            </p>
                            <div className="grid gap-2">
                                <div>
                                    <label className={`${labelClassName} block`} htmlFor="ledger-derivation-scheme">
                                        Path Format
                                    </label>
                                    <select
                                        id="ledger-derivation-scheme"
                                        className={inputClassName}
                                        value={derivationScheme}
                                        disabled={busy}
                                        onChange={(event) => handleSchemeChange(event.target.value as DerivationChoice)}
                                    >
                                        {LEDGER_DERIVATION_SCHEMES.map((scheme) => (
                                            <option key={scheme.id} value={scheme.id}>
                                                {scheme.label}
                                            </option>
                                        ))}
                                        <option value="custom">Custom BIP32 path</option>
                                    </select>
                                </div>

                                {(derivationScheme === 'standard' || derivationScheme === 'ledger-live') && (
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="text-xs text-[#b7c8ba]">Account index</span>
                                        <div className="flex items-center gap-2">
                                            <button
                                                className="cursor-pointer rounded border border-[#36433a] bg-[#202722] px-3 py-1 text-xs font-bold text-[#e7f7e9] hover:border-[#68f58a] disabled:opacity-45"
                                                type="button"
                                                disabled={busy || accountIndex <= 0}
                                                onClick={() => handleAccountIndexChange(accountIndex - 1)}
                                            >
                                                −
                                            </button>
                                            <span className="min-w-8 text-center font-mono text-sm font-bold text-[#e7f7e9]">
                                                {accountIndex}
                                            </span>
                                            <button
                                                className="cursor-pointer rounded border border-[#36433a] bg-[#202722] px-3 py-1 text-xs font-bold text-[#e7f7e9] hover:border-[#68f58a] disabled:opacity-45"
                                                type="button"
                                                disabled={busy}
                                                onClick={() => handleAccountIndexChange(accountIndex + 1)}
                                            >
                                                +
                                            </button>
                                        </div>
                                    </div>
                                )}

                                {derivationScheme === 'custom' && (
                                    <div className="flex gap-2">
                                        <input
                                            className={`${inputClassName} flex-1 font-mono text-xs`}
                                            placeholder="44'/501'/0'/0'"
                                            value={customPath}
                                            disabled={busy}
                                            onChange={(event) => setCustomPath(event.target.value)}
                                        />
                                        <button
                                            className={`${secondaryButtonClassName} shrink-0 px-3 py-2 text-xs`}
                                            type="button"
                                            disabled={busy || !customPath.trim()}
                                            onClick={handleLoadCustomPath}
                                        >
                                            Load
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>
                    )}

                    {pubkey && (
                        <div className="grid gap-3">
                            <div className={panelClassName}>
                                <p className="mt-0 mb-1.5 text-[11px] tracking-[0.12em] text-[#68f58a] uppercase">
                                    Device Public Key (Ed25519)
                                </p>
                                <p className="m-0 font-mono text-xs break-all text-[#e7f7e9]">{pubkey}</p>
                                {verifiedOnDevice && (
                                    <p className="mt-2 mb-0 text-xs font-semibold text-[#68f58a]">
                                        Verified on Ledger screen.
                                    </p>
                                )}
                                {expectedAddress && (
                                    <p
                                        className={`mt-2 mb-0 text-xs font-semibold ${
                                            addressMatchesExpected ? 'text-[#68f58a]' : 'text-[#ff8f8f]'
                                        }`}
                                    >
                                        {addressMatchesExpected
                                            ? 'Matches the active Paranoid account.'
                                            : `Address mismatch! Active Paranoid account is ${expectedAddress}.`}
                                    </p>
                                )}
                            </div>

                            <button
                                className={secondaryButtonClassName}
                                type="button"
                                disabled={busy}
                                onClick={() => void handleVerifyOnDevice()}
                            >
                                {busy ? 'Waiting for Ledger...' : 'Verify address on Ledger screen'}
                            </button>

                            {mode === 'connect' && !addedSuccess && (
                                <div className="grid gap-2.5">
                                    <div>
                                        <label className={`${labelClassName} block`} htmlFor="ledger-label">
                                            Account Label
                                        </label>
                                        <input
                                            id="ledger-label"
                                            className={inputClassName}
                                            maxLength={40}
                                            value={accountLabel}
                                            onChange={(event) => {
                                                setLabelTouched(true);
                                                setAccountLabel(event.target.value);
                                            }}
                                            disabled={busy || addHardware.isPending}
                                        />
                                    </div>
                                    {addHardware.isError && (
                                        <p className={errorClassName}>{errorMessage(addHardware.error)}</p>
                                    )}
                                    <button
                                        className={buttonClassName}
                                        type="button"
                                        disabled={
                                            busy ||
                                            addHardware.isPending ||
                                            Boolean(vaultStatus.data && !vaultStatus.data.unlocked)
                                        }
                                        onClick={handleAddAccount}
                                    >
                                        {addHardware.isPending ? 'Adding...' : 'Add Ledger Wallet'}
                                    </button>
                                </div>
                            )}

                            {addedSuccess && (
                                <div className="rounded-[6px] border border-[#2f5d3e] bg-[#122017] p-3 text-xs text-[#b9ffca]">
                                    <p className="mt-0 mb-2 font-semibold text-[#68f58a]">
                                        Ledger wallet added and selected as active.
                                    </p>
                                    <button
                                        className={`${buttonClassName} w-full`}
                                        type="button"
                                        onClick={() => window.close()}
                                    >
                                        Done — Close Window
                                    </button>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {statusMessage && (
                <p className="my-3 rounded-[6px] border border-[#2f5d3e] bg-[#122017] p-3 text-xs leading-relaxed text-[#b9ffca]">
                    {statusMessage}
                </p>
            )}
            {error && <p className={errorClassName}>{error}</p>}
        </WalletFrame>
    );
}
