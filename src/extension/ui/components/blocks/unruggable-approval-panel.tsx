import { PublicKey } from '@solana/web3.js';
import { useEffect, useRef, useState } from 'react';
import {
    base64ToBytes,
    bytesToBase64,
    connectSerialPort,
    connectWithTransport,
    isValidUnruggablePin,
    isWebBluetoothSupported,
    isWebSerialSupported,
    requestUnruggableBleDevice,
    requestUnruggableSerialPort,
    sha256Hex,
    tryAutoReconnectUsb,
    WebBluetoothTransport,
    type ConnectedUnruggableSession,
    type UnruggableDeviceInfo,
} from '@/extension/hardware/unruggable';
import type { ApprovalDetails, HardwareSigningRequest } from '@/extension/shared/messages';
import { errorMessage } from '@/extension/shared/runtime-messaging';
import { verifyEd25519Signature } from '@/extension/shared/signer';
import {
    buttonClassName,
    errorClassName,
    inputClassName,
    panelClassName,
    secondaryButtonClassName,
    warningClassName,
} from '@/extension/ui/components/ui/styles';

export function UnruggableApprovalPanel({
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
    const sessionRef = useRef<ConnectedUnruggableSession | null>(null);
    const [connected, setConnected] = useState(false);
    const [transportKind, setTransportKind] = useState<'usb' | 'ble' | null>(null);
    const [info, setInfo] = useState<UnruggableDeviceInfo | null>(null);
    const [devicePubkey, setDevicePubkey] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState('');
    const [error, setError] = useState('');
    const [pin, setPin] = useState('');
    const [showBrowserPin, setShowBrowserPin] = useState(false);
    const [payloadHashes, setPayloadHashes] = useState<string[]>([]);

    useEffect(() => {
        onHardwareBusyChange(busy);
    }, [busy, onHardwareBusyChange]);

    // Compute SHA-256 request hashes matching Unruggable's `REQUEST HASH` screen for blind signing.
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
        setInfo(null);
        setDevicePubkey(null);
        if (current) {
            await current.client.close().catch(() => undefined);
        }
    };

    const attachSession = (session: ConnectedUnruggableSession) => {
        sessionRef.current = session;
        setConnected(true);
        setTransportKind(session.transport.kind);
        setInfo(session.info);
        setDevicePubkey(session.pubkey);
        setError('');
        setStatus('');
        session.client.onDisconnect((reason) => {
            if (sessionRef.current === session) {
                sessionRef.current = null;
                setConnected(false);
                setTransportKind(null);
                setInfo(null);
                setDevicePubkey(null);
                setBusy(false);
                setStatus('');
                if (reason) setError(reason);
            }
        });
    };

    // Attempt silent reconnect to a previously authorized USB port on open.
    useEffect(() => {
        let cancelled = false;
        const autoConnect = async () => {
            if (!isWebSerialSupported()) return;
            setBusy(true);
            setStatus('Checking for connected Unruggable USB device...');
            try {
                const session = await tryAutoReconnectUsb({
                    expectedAddress: hardwareSigner.address,
                    expectedDeviceMac: hardwareSigner.deviceMac,
                });
                if (cancelled) {
                    if (session) await session.client.close().catch(() => undefined);
                    return;
                }
                if (session) {
                    attachSession(session);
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
    }, [hardwareSigner.address, hardwareSigner.deviceMac]);

    const refreshDeviceInfo = async () => {
        const current = sessionRef.current;
        if (!current) return null;
        const nextInfo = await current.client.getInfo();
        const nextPubkey = nextInfo.keyState === 'READY' ? await current.client.getPubkey() : null;
        setInfo(nextInfo);
        setDevicePubkey(nextPubkey);
        return { info: nextInfo, pubkey: nextPubkey };
    };

    const handleConnectUsb = async (showAllPorts = false) => {
        setError('');
        setBusy(true);
        setStatus('Select your Unruggable USB device...');
        try {
            const port = await requestUnruggableSerialPort({ showAllPorts });
            setStatus('Opening USB serial connection and probing Unruggable...');
            await detachSession();
            const session = await connectSerialPort(port);
            attachSession(session);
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
        setStatus('Select your Unruggable (URG-A1) Bluetooth device...');
        try {
            const device = await requestUnruggableBleDevice();
            setStatus('Connecting over Bluetooth GATT and probing Unruggable...');
            await detachSession();
            const session = await connectWithTransport(new WebBluetoothTransport(device));
            attachSession(session);
        } catch (err) {
            setError(errorMessage(err));
            setStatus('');
        } finally {
            setBusy(false);
        }
    };

    const handleUnlock = async (enteredPin?: string) => {
        const current = sessionRef.current;
        if (!current) return;
        setError('');
        if (enteredPin !== undefined && !isValidUnruggablePin(enteredPin)) {
            setError('PIN must be exactly 6 numeric digits.');
            return;
        }
        setBusy(true);
        setStatus(
            enteredPin !== undefined
                ? 'Verifying PIN on Unruggable...'
                : 'Enter your 6-digit PIN directly on your Unruggable screen using the button...'
        );
        try {
            if (enteredPin !== undefined) {
                await current.client.unlockWithPin(enteredPin);
                setPin('');
            } else {
                await current.client.unlockOnDevice();
            }
            await refreshDeviceInfo();
            setStatus('Unruggable unlocked. Click Sign on Unruggable to review and approve.');
        } catch (err) {
            setError(errorMessage(err));
            setStatus('');
            await refreshDeviceInfo().catch(() => undefined);
        } finally {
            setBusy(false);
        }
    };

    const handleSign = async () => {
        const current = sessionRef.current;
        if (!current || !info) return;
        setError('');
        setBusy(true);
        try {
            // Re-verify active device identity before signing.
            const livePubkey = await current.client.getPubkey();
            if (livePubkey !== hardwareSigner.address) {
                throw new Error(
                    `Connected Unruggable address (${livePubkey}) does not match the active account (${hardwareSigner.address}).`
                );
            }

            // Refresh blockhash once right before sending SIGN: so the user has the full 60s window.
            let activePayloads = hardwareSigner.payloads;
            if (canRefreshBlockhash && onRefreshBeforeSign) {
                setStatus('Refreshing recent blockhash before hardware signing...');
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
                if (messageBytes.length > info.maxSignBytes) {
                    throw new Error(
                        `${payload.label} is ${messageBytes.length} bytes, exceeding this Unruggable device's ${info.maxSignBytes}-byte limit.`
                    );
                }
                const stepPrefix =
                    activePayloads.length > 1 ? `(${index + 1}/${activePayloads.length}) ` : '';
                setStatus(
                    `${stepPrefix}Review on your Unruggable screen and hold the button for 2 seconds to sign...`
                );
                const signature = await current.client.sign(messageBytes, {
                    maxSignBytes: info.maxSignBytes,
                });
                if (!verifyEd25519Signature(expectedKey, messageBytes, signature)) {
                    throw new Error('Hardware returned a signature that failed local Ed25519 verification.');
                }
                signatures.push(bytesToBase64(signature));
            }

            setStatus('Signature verified. Completing request...');
            await detachSession();
            onSigned(signatures);
        } catch (err) {
            setError(errorMessage(err));
            setStatus('');
            await refreshDeviceInfo().catch(() => undefined);
        } finally {
            setBusy(false);
        }
    };

    const addressMatches = devicePubkey !== null && devicePubkey === hardwareSigner.address;
    const isUnlocked = Boolean(info && (info.sessionUnlocked || !info.finalized || info.authMode === 'NONE'));
    const canSignNow =
        connected &&
        Boolean(info) &&
        info?.keyState === 'READY' &&
        !info?.locked &&
        addressMatches &&
        isUnlocked;

    return (
        <div className={`${panelClassName} border-[#2f5d3e] bg-[#122017]`}>
            <div className="flex items-center justify-between gap-2">
                <p className="m-0 text-[11px] font-semibold tracking-[0.12em] text-[#68f58a] uppercase">
                    Unruggable Hardware Signer
                </p>
                {connected && (
                    <span className="text-[10px] tracking-[0.08em] text-[#b9ffca] uppercase">
                        {transportKind === 'ble' ? 'BLE' : 'USB'} Connected
                    </span>
                )}
            </div>

            {payloadHashes.length > 0 && (
                <div className="mt-2.5 rounded border border-[#29332c] bg-[#0f1411] p-2.5 text-[11px] text-[#b7c8ba]">
                    <p className="mt-0 mb-1 text-[10px] tracking-[0.1em] text-[#829486] uppercase">
                        Payload SHA-256 (for Unruggable blind-sign verification)
                    </p>
                    {payloadHashes.map((hash, index) => (
                        <p key={index} className="m-0 font-mono text-[11px] break-all text-[#e7f7e9]">
                            {payloadHashes.length > 1 ? `#${index + 1}: ` : ''}
                            {hash}
                        </p>
                    ))}
                </div>
            )}

            {!connected ? (
                <div className="mt-3 grid gap-2">
                    <p className="m-0 text-xs text-[#b7c8ba]">
                        Connect your Unruggable device ({hardwareSigner.address.slice(0, 6)}...
                        {hardwareSigner.address.slice(-6)}) to sign.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                        {isWebSerialSupported() && (
                            <button
                                className={buttonClassName}
                                type="button"
                                disabled={busy || disabled}
                                onClick={() => void handleConnectUsb(false)}
                            >
                                Connect USB
                            </button>
                        )}
                        {isWebBluetoothSupported() && (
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
                    {isWebSerialSupported() && (
                        <button
                            className="cursor-pointer border-0 bg-transparent p-0 text-left text-[11px] text-[#829486] underline hover:text-[#e7f7e9] disabled:opacity-45"
                            type="button"
                            disabled={busy || disabled}
                            onClick={() => void handleConnectUsb(true)}
                        >
                            Show all serial ports
                        </button>
                    )}
                </div>
            ) : info?.locked ? (
                <p className={errorClassName}>
                    This Unruggable device is permanently locked out after exhausting its 10 PIN attempts.
                </p>
            ) : info?.keyState !== 'READY' ? (
                <p className={errorClassName}>
                    Connected Unruggable device is not initialized (`KEY_STATE={info?.keyState ?? 'UNKNOWN'}`).
                </p>
            ) : !addressMatches ? (
                <div className="mt-3 grid gap-2">
                    <p className={errorClassName}>
                        Wrong Unruggable device connected. Expected {hardwareSigner.address}, found {devicePubkey}.
                    </p>
                    <button
                        className={secondaryButtonClassName}
                        type="button"
                        disabled={busy || disabled}
                        onClick={() => void handleConnectUsb(false)}
                    >
                        Switch USB Device
                    </button>
                </div>
            ) : !isUnlocked ? (
                <div className="mt-3 grid gap-2">
                    <p className="m-0 text-xs text-[#b7c8ba]">
                        Device is locked ({info.retriesLeft}/10 PIN attempts remaining). Unlock to sign.
                    </p>
                    {info.localPin && (
                        <button
                            className={buttonClassName}
                            type="button"
                            disabled={busy || disabled}
                            onClick={() => void handleUnlock()}
                        >
                            {busy ? 'Waiting for Device PIN...' : 'Unlock on Device Screen (Recommended)'}
                        </button>
                    )}
                    {(!info.localPin || showBrowserPin) && (
                        <div className="grid gap-2">
                            <input
                                className={inputClassName}
                                type="password"
                                inputMode="numeric"
                                maxLength={6}
                                placeholder="6-digit Unruggable PIN"
                                value={pin}
                                onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 6))}
                                disabled={busy || disabled}
                            />
                            <button
                                className={info.localPin ? secondaryButtonClassName : buttonClassName}
                                type="button"
                                disabled={busy || disabled || pin.length !== 6}
                                onClick={() => void handleUnlock(pin)}
                            >
                                Unlock with PIN
                            </button>
                        </div>
                    )}
                    {info.localPin && !showBrowserPin && (
                        <button
                            className="cursor-pointer border-0 bg-transparent p-0 text-left text-[11px] text-[#829486] underline hover:text-[#e7f7e9] disabled:opacity-45"
                            type="button"
                            disabled={busy || disabled}
                            onClick={() => setShowBrowserPin(true)}
                        >
                            Enter PIN in browser instead
                        </button>
                    )}
                </div>
            ) : (
                <div className="mt-3 grid gap-2">
                    <p className="m-0 text-xs text-[#b9ffca]">
                        Unruggable verified and unlocked. Click below, then review and hold the hardware button to
                        approve.
                    </p>
                    <button
                        className={buttonClassName}
                        type="button"
                        disabled={!canSignNow || busy || disabled}
                        onClick={() => void handleSign()}
                    >
                        {busy
                            ? 'Waiting for Unruggable Confirmation...'
                            : hardwareSigner.payloads.length > 1
                              ? `Sign ${hardwareSigner.payloads.length} Transactions on Unruggable`
                              : 'Sign on Unruggable'}
                    </button>
                </div>
            )}

            {status && <p className={warningClassName}>{status}</p>}
            {error && <p className={errorClassName}>{error}</p>}
        </div>
    );
}
