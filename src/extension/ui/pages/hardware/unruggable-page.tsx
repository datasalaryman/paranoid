import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
    connectSerialPort,
    connectWithTransport,
    isValidUnruggablePin,
    isWebBluetoothSupported,
    isWebSerialSupported,
    requestUnruggableBleDevice,
    requestUnruggableSerialPort,
    tryAutoReconnectUsb,
    WebBluetoothTransport,
    type ConnectedUnruggableSession,
    type UnruggableDeviceInfo,
} from '@/extension/hardware/unruggable';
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
    warningClassName,
} from '@/extension/ui/components/ui/styles';
import { showToast } from '@/extension/ui/components/ui/toast';

export function UnruggablePage({
    mode = 'connect',
    expectedAddress,
    expectedDeviceMac,
}: {
    mode?: 'connect' | 'verify';
    expectedAddress?: string;
    expectedDeviceMac?: string;
}) {
    const queryClient = useQueryClient();
    const sessionRef = useRef<ConnectedUnruggableSession | null>(null);

    const [connected, setConnected] = useState(false);
    const [transportKind, setTransportKind] = useState<'usb' | 'ble' | null>(null);
    const [info, setInfo] = useState<UnruggableDeviceInfo | null>(null);
    const [pubkey, setPubkey] = useState<string | null>(null);
    const [statusMessage, setStatusMessage] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [qrShown, setQrShown] = useState(false);
    const [accountLabel, setAccountLabel] = useState('Unruggable');
    const [addedSuccess, setAddedSuccess] = useState(false);

    // Phase 3 blank-device setup state
    const [setupPin, setSetupPin] = useState('');
    const [setupPinConfirm, setSetupPinConfirm] = useState('');
    const [unlockPin, setUnlockPin] = useState('');
    const [showBrowserPinUnlock, setShowBrowserPinUnlock] = useState(false);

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
            address: string;
            label?: string;
            deviceMac?: string;
            boardProfile?: string;
            transport?: 'usb' | 'ble';
        }) => sendMessage({ type: 'wallet:add-hardware', ...payload }),
        onSuccess: async () => {
            setAddedSuccess(true);
            showToast('Unruggable wallet added to Paranoid.', 'success');
            await queryClient.invalidateQueries({ queryKey: ['wallet-status'] });
        },
    });

    const detachSession = async () => {
        const current = sessionRef.current;
        sessionRef.current = null;
        setConnected(false);
        setTransportKind(null);
        setInfo(null);
        setPubkey(null);
        setQrShown(false);
        if (current) {
            await current.client.close().catch(() => undefined);
        }
    };

    const attachSession = (session: ConnectedUnruggableSession) => {
        sessionRef.current = session;
        setConnected(true);
        setTransportKind(session.transport.kind);
        setInfo(session.info);
        setPubkey(session.pubkey);
        setQrShown(false);
        setError('');
        setStatusMessage('');
        session.client.onDisconnect((reason) => {
            if (sessionRef.current === session) {
                sessionRef.current = null;
                setConnected(false);
                setTransportKind(null);
                setInfo(null);
                setPubkey(null);
                setQrShown(false);
                setBusy(false);
                setStatusMessage('');
                if (reason) setError(reason);
            }
        });
    };

    const refreshDeviceState = async () => {
        const current = sessionRef.current;
        if (!current) return;
        const nextInfo = await current.client.getInfo();
        let nextPubkey: string | null = null;
        if (nextInfo.keyState === 'READY') {
            nextPubkey = await current.client.getPubkey();
        }
        setInfo(nextInfo);
        setPubkey(nextPubkey);
    };

    useEffect(() => {
        let cancelled = false;
        const autoConnect = async () => {
            if (!isWebSerialSupported()) return;
            setBusy(true);
            setStatusMessage('Checking for previously authorized Unruggable USB device...');
            try {
                const session = await tryAutoReconnectUsb({
                    expectedAddress,
                    expectedDeviceMac,
                });
                if (cancelled) {
                    if (session) await session.client.close().catch(() => undefined);
                    return;
                }
                if (session) {
                    attachSession(session);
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
    }, [expectedAddress, expectedDeviceMac]);

    const handleConnectUsb = async (showAllPorts = false) => {
        setError('');
        setAddedSuccess(false);
        setBusy(true);
        setStatusMessage('Select your Unruggable USB device...');
        try {
            // Invoke Web Serial requestPort synchronously before any await so user activation is preserved.
            const port = await requestUnruggableSerialPort({ showAllPorts });
            setStatusMessage('Opening USB serial connection and probing Unruggable...');
            await detachSession();
            const session = await connectSerialPort(port);
            attachSession(session);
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
        setStatusMessage('Select your Unruggable (URG-A1) Bluetooth device and complete passkey pairing...');
        try {
            // Invoke Web Bluetooth requestDevice synchronously before any await so user activation is preserved.
            const device = await requestUnruggableBleDevice();
            setStatusMessage('Connecting over Bluetooth GATT and probing Unruggable...');
            await detachSession();
            const session = await connectWithTransport(new WebBluetoothTransport(device));
            attachSession(session);
        } catch (err) {
            setError(errorMessage(err));
            setStatusMessage('');
        } finally {
            setBusy(false);
        }
    };

    const handleToggleQr = async () => {
        const current = sessionRef.current;
        if (!current) return;
        setError('');
        setBusy(true);
        try {
            if (qrShown) {
                await current.client.hideReceiveQr();
                setQrShown(false);
            } else {
                await current.client.showReceiveQr();
                setQrShown(true);
            }
        } catch (err) {
            setError(errorMessage(err));
        } finally {
            setBusy(false);
        }
    };

    const handleSetModePin = async () => {
        const current = sessionRef.current;
        if (!current) return;
        setError('');
        if (!isValidUnruggablePin(setupPin)) {
            setError('Enter a 6-digit numeric PIN.');
            return;
        }
        if (setupPin !== setupPinConfirm) {
            setError('PIN entries do not match.');
            return;
        }
        setBusy(true);
        setStatusMessage('Hold the button on your Unruggable device for 2 seconds to confirm PIN setup...');
        try {
            await current.client.setModePin(setupPin);
            setSetupPin('');
            setSetupPinConfirm('');
            await refreshDeviceState();
            setStatusMessage('PIN configured on device.');
        } catch (err) {
            setError(errorMessage(err));
            setStatusMessage('');
        } finally {
            setBusy(false);
        }
    };

    const handleUnlockDevice = async (pin?: string) => {
        const current = sessionRef.current;
        if (!current) return;
        setError('');
        setBusy(true);
        setStatusMessage(
            pin
                ? 'Verifying PIN on Unruggable...'
                : 'Enter your 6-digit PIN directly on your Unruggable device using the button...'
        );
        try {
            if (pin) {
                await current.client.unlockWithPin(pin);
                setUnlockPin('');
            } else {
                await current.client.unlockOnDevice();
            }
            await refreshDeviceState();
            setStatusMessage('Device unlocked.');
        } catch (err) {
            setError(errorMessage(err));
            setStatusMessage('');
            await refreshDeviceState().catch(() => undefined);
        } finally {
            setBusy(false);
        }
    };

    const handleGenerateKey = async () => {
        const current = sessionRef.current;
        if (!current) return;
        setError('');
        setBusy(true);
        setStatusMessage('Hold the button on your Unruggable device for 2 seconds to create a new wallet key...');
        try {
            const { pubkey: generatedPubkey } = await current.client.generateKey();
            await refreshDeviceState();
            setPubkey(generatedPubkey);
            setStatusMessage('New wallet key generated inside the hardware secure element.');
        } catch (err) {
            setError(errorMessage(err));
            setStatusMessage('');
            await refreshDeviceState().catch(() => undefined);
        } finally {
            setBusy(false);
        }
    };

    const handleAddAccount = () => {
        if (!pubkey || !info) return;
        addHardware.mutate({
            address: pubkey,
            label: accountLabel.trim() || 'Unruggable',
            deviceMac: info.deviceMac,
            boardProfile: info.boardProfile,
            transport: transportKind ?? 'usb',
        });
    };

    const addressMatchesExpected = !expectedAddress || (pubkey !== null && pubkey === expectedAddress);
    const serialSupported = isWebSerialSupported();
    const bleSupported = isWebBluetoothSupported();

    return (
        <WalletFrame eyebrow={mode === 'verify' ? 'PARANOID / VERIFY UNRUGGABLE' : 'PARANOID / CONNECT UNRUGGABLE'}>
            <h1 className="mt-2 mb-2 text-2xl leading-[1.15] font-bold">
                {mode === 'verify' ? 'Verify Unruggable Address' : 'Unruggable Hardware Wallet'}
            </h1>
            <p className="mb-4 text-sm leading-normal text-[#b7c8ba]">
                {mode === 'verify'
                    ? 'Connect your Unruggable device to verify the active wallet address directly on the hardware screen.'
                    : 'Connect your Unruggable ESP32 hardware signer over USB or Bluetooth. Private keys never leave the device.'}
            </p>

            {vaultStatus.data && !vaultStatus.data.unlocked && (
                <div className={panelClassName}>
                    <p className="mt-0 mb-2 text-xs font-semibold text-[#ffce73]">
                        {vaultStatus.data.configured
                            ? 'Paranoid vault is locked. Unlock it before saving your Unruggable account.'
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
                    {serialSupported && (
                        <button
                            className={buttonClassName}
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConnectUsb(false)}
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
                    {serialSupported && (
                        <button
                            className="cursor-pointer border-0 bg-transparent py-1 text-left text-xs text-[#829486] underline hover:text-[#e7f7e9] disabled:opacity-45"
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConnectUsb(true)}
                        >
                            Device not listed? Show all serial ports
                        </button>
                    )}
                    {!serialSupported && !bleSupported && (
                        <p className={errorClassName}>
                            Neither Web Serial nor Web Bluetooth is available in this browser. Use Chrome or Chromium.
                        </p>
                    )}
                    {bleSupported && (
                        <p className="m-0 text-xs leading-relaxed text-[#829486]">
                            Bluetooth requires V2 firmware with Secure Connections passkey pairing (6-digit code shown
                            on the Unruggable display). Unplug USB before connecting over BLE.
                        </p>
                    )}
                </div>
            ) : (
                <div className="grid gap-3">
                    <div className={panelClassName}>
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold tracking-[0.1em] text-[#68f58a] uppercase">
                                Connected via {transportKind === 'ble' ? 'Bluetooth (BLE)' : 'USB Serial'}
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
                        {info && (
                            <dl className="mt-3 mb-0 grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
                                <dt className="text-[#829486]">Firmware</dt>
                                <dd className="m-0 font-mono text-[#e7f7e9]">
                                    v{info.firmwareVersion} (P{info.protocolVersion})
                                </dd>
                                <dt className="text-[#829486]">Board</dt>
                                <dd className="m-0 font-mono text-[#e7f7e9]">{info.boardProfile}</dd>
                                {info.deviceMac && (
                                    <>
                                        <dt className="text-[#829486]">Device MAC</dt>
                                        <dd className="m-0 font-mono text-[#e7f7e9]">{info.deviceMac}</dd>
                                    </>
                                )}
                                <dt className="text-[#829486]">Key state</dt>
                                <dd className="m-0 font-mono text-[#e7f7e9]">{info.keyState}</dd>
                                <dt className="text-[#829486]">PIN status</dt>
                                <dd className="m-0 font-mono text-[#e7f7e9]">
                                    {info.locked
                                        ? 'LOCKED OUT'
                                        : info.sessionUnlocked
                                          ? `Unlocked (${info.unlockRemainingSecs}s)`
                                          : info.finalized
                                            ? `Locked (${info.retriesLeft}/10 tries)`
                                            : 'Not set'}
                                </dd>
                                <dt className="text-[#829486]">Max payload</dt>
                                <dd className="m-0 font-mono text-[#e7f7e9]">{info.maxSignBytes} bytes</dd>
                            </dl>
                        )}
                    </div>

                    {info?.locked && (
                        <p className={errorClassName}>
                            This Unruggable device is permanently locked out after exhausting its 10 PIN attempts.
                        </p>
                    )}

                    {info?.keyState === 'FAULT' && (
                        <p className={errorClassName}>
                            Unruggable reported a secure-element fault (`KEY_STATE=FAULT`). Power-cycle the device and
                            try again.
                        </p>
                    )}

                    {/* Phase 1 & 2: Ready wallet */}
                    {info && info.keyState === 'READY' && pubkey && (
                        <div className="grid gap-3">
                            <div className={panelClassName}>
                                <p className="mt-0 mb-1.5 text-[11px] tracking-[0.12em] text-[#68f58a] uppercase">
                                    Device Public Key (Ed25519)
                                </p>
                                <p className="m-0 font-mono text-xs break-all text-[#e7f7e9]">{pubkey}</p>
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

                            {info.protocolVersion >= 2 && (
                                <button
                                    className={secondaryButtonClassName}
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleToggleQr()}
                                >
                                    {qrShown
                                        ? 'Hide receive QR on device'
                                        : 'Show receive QR on Unruggable screen'}
                                </button>
                            )}

                            {mode === 'connect' && !addedSuccess && (
                                <div className="grid gap-2.5">
                                    <div>
                                        <label className={`${labelClassName} block`} htmlFor="unruggable-label">
                                            Account Label
                                        </label>
                                        <input
                                            id="unruggable-label"
                                            className={inputClassName}
                                            maxLength={40}
                                            value={accountLabel}
                                            onChange={(event) => setAccountLabel(event.target.value)}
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
                                        {addHardware.isPending ? 'Adding...' : 'Add Unruggable Wallet'}
                                    </button>
                                </div>
                            )}

                            {addedSuccess && (
                                <div className="rounded-[6px] border border-[#2f5d3e] bg-[#122017] p-3 text-xs text-[#b9ffca]">
                                    <p className="mt-0 mb-2 font-semibold text-[#68f58a]">
                                        Unruggable wallet added and selected as active.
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

                    {/* Phase 3: Blank device onboarding */}
                    {info && info.keyState === 'UNINITIALIZED' && !info.locked && (
                        <div className={panelClassName}>
                            <p className="mt-0 mb-2 text-xs font-semibold tracking-[0.08em] text-[#ffce73] uppercase">
                                Blank Unruggable Setup
                            </p>
                            <p className={warningClassName}>
                                Your 6-digit PIN is hardware-enforced: 10 failed attempts permanently lock out V2
                                hardware with no reset. Write down your PIN safely.
                            </p>

                            {!info.finalized || info.authMode === 'UNSET' ? (
                                <div className="grid gap-2.5">
                                    <p className="m-0 text-xs text-[#b7c8ba]">
                                        Step 1 of {info.protocolVersion >= 2 ? '2' : '1'}: Choose a 6-digit PIN, then
                                        hold the device button for 2 seconds to confirm.
                                    </p>
                                    <input
                                        className={inputClassName}
                                        type="password"
                                        inputMode="numeric"
                                        maxLength={6}
                                        placeholder="Enter 6-digit PIN"
                                        value={setupPin}
                                        onChange={(event) =>
                                            setSetupPin(event.target.value.replace(/\D/g, '').slice(0, 6))
                                        }
                                        disabled={busy}
                                    />
                                    <input
                                        className={inputClassName}
                                        type="password"
                                        inputMode="numeric"
                                        maxLength={6}
                                        placeholder="Confirm 6-digit PIN"
                                        value={setupPinConfirm}
                                        onChange={(event) =>
                                            setSetupPinConfirm(event.target.value.replace(/\D/g, '').slice(0, 6))
                                        }
                                        disabled={busy}
                                    />
                                    <button
                                        className={buttonClassName}
                                        type="button"
                                        disabled={busy || setupPin.length !== 6 || setupPinConfirm.length !== 6}
                                        onClick={() => void handleSetModePin()}
                                    >
                                        Set Device PIN
                                    </button>
                                </div>
                            ) : !info.sessionUnlocked ? (
                                <div className="grid gap-2.5">
                                    <p className="m-0 text-xs text-[#b7c8ba]">
                                        Step 2 of 2: Unlock your Unruggable device to generate its Ed25519 wallet key in
                                        the Tropic01 secure element.
                                    </p>
                                    {info.localPin && (
                                        <button
                                            className={buttonClassName}
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void handleUnlockDevice()}
                                        >
                                            Unlock on Device Screen (Recommended)
                                        </button>
                                    )}
                                    {(!info.localPin || showBrowserPinUnlock) && (
                                        <div className="grid gap-2">
                                            <input
                                                className={inputClassName}
                                                type="password"
                                                inputMode="numeric"
                                                maxLength={6}
                                                placeholder="6-digit device PIN"
                                                value={unlockPin}
                                                onChange={(event) =>
                                                    setUnlockPin(event.target.value.replace(/\D/g, '').slice(0, 6))
                                                }
                                                disabled={busy}
                                            />
                                            <button
                                                className={info.localPin ? secondaryButtonClassName : buttonClassName}
                                                type="button"
                                                disabled={busy || unlockPin.length !== 6}
                                                onClick={() => void handleUnlockDevice(unlockPin)}
                                            >
                                                Unlock with PIN ({info.retriesLeft}/10 tries left)
                                            </button>
                                        </div>
                                    )}
                                    {info.localPin && !showBrowserPinUnlock && (
                                        <button
                                            className="cursor-pointer border-0 bg-transparent py-1 text-left text-xs text-[#829486] underline hover:text-[#e7f7e9]"
                                            type="button"
                                            disabled={busy}
                                            onClick={() => setShowBrowserPinUnlock(true)}
                                        >
                                            Enter PIN in browser instead
                                        </button>
                                    )}
                                </div>
                            ) : (
                                <div className="grid gap-2.5">
                                    <p className="m-0 text-xs text-[#b7c8ba]">
                                        Device unlocked. Click below and hold the hardware button for 2 seconds to
                                        generate your wallet key on-device.
                                    </p>
                                    <button
                                        className={buttonClassName}
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void handleGenerateKey()}
                                    >
                                        Create Wallet Key on Device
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
