import { PublicKey } from '@solana/web3.js';
import { useEffect, useRef, useState } from 'react';
import {
    connectLedgerHidDevice,
    connectLedgerWithTransport,
    DEFAULT_LEDGER_DERIVATION_PATH,
    isLedgerWebBluetoothSupported,
    isSolanaOffchainMessage,
    isWebHidSupported,
    requestLedgerBleDevice,
    requestLedgerHidDevice,
    tryAutoReconnectLedgerUsb,
    WebBluetoothLedgerTransport,
    type ConnectedLedgerSession,
    type LedgerAppConfig,
    type LedgerDeviceModel,
} from '@/extension/hardware/ledger';
import { base64ToBytes, bytesToBase64, sha256Hex } from '@/extension/hardware/unruggable/protocol';
import type { ApprovalDetails, HardwareSigningRequest } from '@/extension/shared/messages';
import { errorMessage } from '@/extension/shared/runtime-messaging';
import { verifyEd25519Signature } from '@/extension/shared/signer';
import {
    buttonClassName,
    errorClassName,
    panelClassName,
    secondaryButtonClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';

export function LedgerApprovalPanel({
    hardwareSigner,
    disabled,
    canRefreshBlockhash,
    onRefreshBeforeSign,
    onHardwareBusyChange,
    onSigned,
}: {
    hardwareSigner: HardwareSigningRequest;
    disabled: boolean;
    canRefreshBlockhash: boolean;
    onRefreshBeforeSign?: () => Promise<ApprovalDetails>;
    onHardwareBusyChange: (busy: boolean) => void;
    onSigned: (signaturesBase64: string[]) => void;
}) {
    const derivationPath = hardwareSigner.derivationPath ?? DEFAULT_LEDGER_DERIVATION_PATH;
    const sessionRef = useRef<ConnectedLedgerSession | null>(null);
    const [connected, setConnected] = useState(false);
    const [transportKind, setTransportKind] = useState<'usb' | 'ble' | null>(null);
    const [appConfig, setAppConfig] = useState<LedgerAppConfig | null>(null);
    const [deviceModel, setDeviceModel] = useState<LedgerDeviceModel | null>(null);
    const [devicePubkey, setDevicePubkey] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState('');
    const [error, setError] = useState('');
    const [payloadHashes, setPayloadHashes] = useState<string[]>([]);

    const hasUnsupportedRawMessage = hardwareSigner.payloads.some((payload) => {
        if (payload.payloadType !== 'message') return false;
        try {
            return !isSolanaOffchainMessage(base64ToBytes(payload.messageBase64));
        } catch {
            return true;
        }
    });

    useEffect(() => {
        onHardwareBusyChange(busy);
    }, [busy, onHardwareBusyChange]);

    useEffect(() => {
        let cancelled = false;
        const computeHashes = async () => {
            try {
                const hashes = await Promise.all(
                    hardwareSigner.payloads.map((payload) => sha256Hex(base64ToBytes(payload.messageBase64)))
                );
                if (!cancelled) setPayloadHashes(hashes);
            } catch {
                if (!cancelled) setPayloadHashes([]);
            }
        };
        void computeHashes();
        return () => {
            cancelled = true;
        };
    }, [hardwareSigner.payloads]);

    const detachSession = async () => {
        const current = sessionRef.current;
        sessionRef.current = null;
        setConnected(false);
        setTransportKind(null);
        setAppConfig(null);
        setDeviceModel(null);
        setDevicePubkey(null);
        if (current) {
            await current.client.close().catch(() => undefined);
        }
    };

    const attachSession = async (session: ConnectedLedgerSession) => {
        const { address } = await session.client.getAddress(derivationPath, { confirm: false });
        sessionRef.current = session;
        setConnected(true);
        setTransportKind(session.transport.kind);
        setAppConfig(session.appConfig);
        setDeviceModel(session.deviceModel);
        setDevicePubkey(address);
        setError('');
        setStatus('');
        session.client.onDisconnect((reason) => {
            if (sessionRef.current === session) {
                sessionRef.current = null;
                setConnected(false);
                setTransportKind(null);
                setAppConfig(null);
                setDeviceModel(null);
                setDevicePubkey(null);
                setBusy(false);
                setStatus('');
                if (reason) setError(reason);
            }
        });
    };

    // Attempt silent reconnect to a previously authorized WebHID Ledger device on open.
    useEffect(() => {
        let cancelled = false;
        const autoConnect = async () => {
            if (!isWebHidSupported()) return;
            setBusy(true);
            setStatus('Checking for connected Ledger USB device...');
            try {
                const session = await tryAutoReconnectLedgerUsb({
                    expectedAddress: hardwareSigner.address,
                    derivationPath,
                });
                if (cancelled) {
                    if (session) await session.client.close().catch(() => undefined);
                    return;
                }
                if (session) {
                    await attachSession(session);
                } else {
                    setStatus('');
                }
            } catch {
                if (!cancelled) setStatus('');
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
    }, [hardwareSigner.address, derivationPath]);

    const refreshDeviceState = async () => {
        const current = sessionRef.current;
        if (!current) return;
        const [nextConfig, nextAddress] = await Promise.all([
            current.client.getAppConfiguration(),
            current.client.getAddress(derivationPath, { confirm: false }),
        ]);
        setAppConfig(nextConfig);
        setDevicePubkey(nextAddress.address);
    };

    const handleConnectUsb = async () => {
        setError('');
        setBusy(true);
        setStatus('Select your Ledger USB device (make sure the Solana app is open)...');
        try {
            // Invoke WebHID requestDevice synchronously before any await so user activation is preserved.
            const device = await requestLedgerHidDevice();
            setStatus('Opening Ledger USB connection and querying Solana app...');
            await detachSession();
            const session = await connectLedgerHidDevice(device);
            await attachSession(session);
        } catch (err) {
            setError(errorMessage(err));
            setStatus('');
        } finally {
            setBusy(false);
        }
    };

    const handleConnectBle = async () => {
        setError('');
        setBusy(true);
        setStatus('Select your Ledger Bluetooth device (Nano X, Stax, Flex, or Nano Gen 5)...');
        try {
            const device = await requestLedgerBleDevice();
            setStatus('Connecting over Bluetooth GATT and querying Solana app...');
            await detachSession();
            const session = await connectLedgerWithTransport(new WebBluetoothLedgerTransport(device));
            await attachSession(session);
        } catch (err) {
            setError(errorMessage(err));
            setStatus('');
        } finally {
            setBusy(false);
        }
    };

    const handleSign = async () => {
        const current = sessionRef.current;
        if (!current) return;
        setError('');
        setBusy(true);
        try {
            const live = await current.client.getAddress(derivationPath, { confirm: false });
            if (live.address !== hardwareSigner.address) {
                setDevicePubkey(live.address);
                throw new Error(
                    `Connected Ledger address at ${derivationPath} (${live.address}) does not match the active account (${hardwareSigner.address}).`
                );
            }

            // Refresh blockhash once right before sending signing APDUs so the user has the full review window.
            let activePayloads = hardwareSigner.payloads;
            if (canRefreshBlockhash && onRefreshBeforeSign) {
                setStatus('Refreshing recent blockhash before Ledger signing...');
                const refreshed = await onRefreshBeforeSign();
                if (refreshed.hardwareSigner?.payloads.length) {
                    activePayloads = refreshed.hardwareSigner.payloads;
                }
            }

            const expectedKey = new PublicKey(hardwareSigner.address);
            const signatures: string[] = [];

            for (let index = 0; index < activePayloads.length; index += 1) {
                const payload = activePayloads[index]!;
                const messageBytes = base64ToBytes(payload.messageBase64);
                const stepPrefix = activePayloads.length > 1 ? `(${index + 1}/${activePayloads.length}) ` : '';
                setStatus(`${stepPrefix}Review and approve on your Ledger device screen...`);
                const signature = await current.client.signPayload(
                    derivationPath,
                    messageBytes,
                    payload.payloadType ?? 'transaction'
                );
                if (!verifyEd25519Signature(expectedKey, messageBytes, signature)) {
                    throw new Error('Ledger returned a signature that failed local Ed25519 verification.');
                }
                signatures.push(bytesToBase64(signature));
            }

            setStatus('Signature verified. Completing request...');
            await detachSession();
            onSigned(signatures);
        } catch (err) {
            setError(errorMessage(err));
            setStatus('');
            await refreshDeviceState().catch(() => undefined);
        } finally {
            setBusy(false);
        }
    };

    const addressMatches = devicePubkey !== null && devicePubkey === hardwareSigner.address;
    const canSignNow = connected && addressMatches && !hasUnsupportedRawMessage;

    return (
        <div className={`${panelClassName} border-[#2f5d3e] bg-[#122017]`}>
            <div className="flex items-center justify-between gap-2">
                <p className="m-0 text-[11px] font-semibold tracking-[0.12em] text-[#68f58a] uppercase">
                    Ledger Hardware Signer
                </p>
                {connected && (
                    <span className="text-[10px] tracking-[0.08em] text-[#b9ffca] uppercase">
                        {deviceModel?.name ?? 'Ledger'} · {transportKind === 'ble' ? 'BLE' : 'USB'}
                    </span>
                )}
            </div>

            <p className="mt-1.5 mb-0 font-mono text-[11px] text-[#829486]">
                Path: {derivationPath}
                {appConfig ? ` · Solana App v${appConfig.version}` : ''}
            </p>

            {payloadHashes.length > 0 && (
                <div className="mt-2.5 rounded border border-[#29332c] bg-[#0f1411] p-2.5 text-[11px] text-[#b7c8ba]">
                    <p className="mt-0 mb-1 text-[10px] tracking-[0.1em] text-[#829486] uppercase">
                        Payload SHA-256
                    </p>
                    {payloadHashes.map((hash, index) => (
                        <p key={index} className="m-0 font-mono text-[11px] break-all text-[#e7f7e9]">
                            {payloadHashes.length > 1 ? `#${index + 1}: ` : ''}
                            {hash}
                        </p>
                    ))}
                </div>
            )}

            {hasUnsupportedRawMessage && (
                <p className={errorClassName}>
                    This site requested raw message signing without the Solana off-chain message header (
                    <code>\xffsolana offchain</code>). Ledger&apos;s Solana app blocks raw byte signing to prevent
                    transaction spoofing.
                </p>
            )}

            {!connected ? (
                <div className="mt-3 grid gap-2">
                    <p className="m-0 text-xs text-[#b7c8ba]">
                        Unlock your Ledger ({hardwareSigner.address.slice(0, 6)}...
                        {hardwareSigner.address.slice(-6)}), open the Solana app, and connect to sign.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                        {isWebHidSupported() && (
                            <button
                                className={buttonClassName}
                                type="button"
                                disabled={busy || disabled}
                                onClick={() => void handleConnectUsb()}
                            >
                                Connect USB
                            </button>
                        )}
                        {isLedgerWebBluetoothSupported() && (
                            <button
                                className={secondaryButtonClassName}
                                type="button"
                                disabled={busy || disabled}
                                onClick={() => void handleConnectBle()}
                            >
                                Connect BLE
                            </button>
                        )}
                    </div>
                </div>
            ) : !addressMatches ? (
                <div className="mt-3 grid gap-2">
                    <p className={errorClassName}>
                        Wrong Ledger device or seed connected. Expected {hardwareSigner.address} at {derivationPath},
                        found {devicePubkey}.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                        {isWebHidSupported() && (
                            <button
                                className={secondaryButtonClassName}
                                type="button"
                                disabled={busy || disabled}
                                onClick={() => void handleConnectUsb()}
                            >
                                Switch USB Device
                            </button>
                        )}
                        {isLedgerWebBluetoothSupported() && (
                            <button
                                className={secondaryButtonClassName}
                                type="button"
                                disabled={busy || disabled}
                                onClick={() => void handleConnectBle()}
                            >
                                Switch BLE Device
                            </button>
                        )}
                    </div>
                </div>
            ) : (
                <div className="mt-3 grid gap-2">
                    {appConfig && !appConfig.blindSigningEnabled && (
                        <p className={warningClassName}>
                            Blind signing is disabled in your Ledger Solana app. Standard transfers clear-sign normally;
                            complex program instructions require enabling Blind Signing in Ledger Solana app settings.
                        </p>
                    )}
                    <p className="m-0 text-xs text-[#b9ffca]">
                        Ledger verified. Click below, then review and approve on your Ledger screen.
                    </p>
                    <button
                        className={buttonClassName}
                        type="button"
                        disabled={!canSignNow || busy || disabled}
                        onClick={() => void handleSign()}
                    >
                        {busy
                            ? 'Waiting for Ledger Confirmation...'
                            : hardwareSigner.payloads.length > 1
                              ? `Sign ${hardwareSigner.payloads.length} Transactions on Ledger`
                              : 'Sign on Ledger'}
                    </button>
                </div>
            )}

            {status && <p className={warningClassName}>{status}</p>}
            {error && <p className={errorClassName}>{error}</p>}
        </div>
    );
}
