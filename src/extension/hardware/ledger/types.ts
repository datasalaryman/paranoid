export type LedgerTransportKind = 'usb' | 'ble';

export type LedgerDeviceModelId = 'blue' | 'nanoS' | 'nanoX' | 'nanoSP' | 'stax' | 'flex' | 'apexP' | 'unknown';

export interface LedgerDeviceModel {
    id: LedgerDeviceModelId;
    name: string;
}

export interface LedgerBleSpec {
    model: LedgerDeviceModel;
    serviceUuid: string;
    notifyUuid: string;
    writeUuid: string;
    writeCmdUuid: string;
}

export interface LedgerAppConfig {
    blindSigningEnabled: boolean;
    pubKeyDisplayMode: number;
    version: string;
    major: number;
    minor: number;
    patch: number;
}

export interface LedgerApduTransport {
    readonly kind: LedgerTransportKind;
    readonly deviceModel: LedgerDeviceModel;
    isOpen(): boolean;
    open(): Promise<void>;
    close(): Promise<void>;
    exchange(apdu: Uint8Array, timeoutMs?: number): Promise<Uint8Array>;
    onDisconnect(listener: (reason?: string) => void): () => void;
}

/** Ledger USB Vendor ID (0x2c97) across all Ledger hardware wallets. */
export const LEDGER_USB_VENDOR_ID = 0x2c97;

/** Standard Ledger HID Usage Page for APDU exchanges (0xffa0). */
export const LEDGER_HID_USAGE_PAGE = 0xffa0;

export const LEDGER_MODELS: Record<LedgerDeviceModelId, LedgerDeviceModel> = {
    blue: { id: 'blue', name: 'Ledger Blue' },
    nanoS: { id: 'nanoS', name: 'Ledger Nano S' },
    nanoX: { id: 'nanoX', name: 'Ledger Nano X' },
    nanoSP: { id: 'nanoSP', name: 'Ledger Nano S Plus' },
    stax: { id: 'stax', name: 'Ledger Stax' },
    flex: { id: 'flex', name: 'Ledger Flex' },
    apexP: { id: 'apexP', name: 'Ledger Nano Gen 5' },
    unknown: { id: 'unknown', name: 'Ledger' },
};

/**
 * Known Ledger Bluetooth Low Energy (GATT) service & characteristic UUID sets.
 * Source: Ledger Device & Transport Identifiers specification.
 */
export const LEDGER_BLE_SPECS: readonly LedgerBleSpec[] = [
    {
        model: LEDGER_MODELS.nanoX,
        serviceUuid: '13d63400-2c97-0004-0000-4c6564676572',
        notifyUuid: '13d63400-2c97-0004-0001-4c6564676572',
        writeUuid: '13d63400-2c97-0004-0002-4c6564676572',
        writeCmdUuid: '13d63400-2c97-0004-0003-4c6564676572',
    },
    {
        model: LEDGER_MODELS.stax,
        serviceUuid: '13d63400-2c97-6004-0000-4c6564676572',
        notifyUuid: '13d63400-2c97-6004-0001-4c6564676572',
        writeUuid: '13d63400-2c97-6004-0002-4c6564676572',
        writeCmdUuid: '13d63400-2c97-6004-0003-4c6564676572',
    },
    {
        model: LEDGER_MODELS.flex,
        serviceUuid: '13d63400-2c97-3004-0000-4c6564676572',
        notifyUuid: '13d63400-2c97-3004-0001-4c6564676572',
        writeUuid: '13d63400-2c97-3004-0002-4c6564676572',
        writeCmdUuid: '13d63400-2c97-3004-0003-4c6564676572',
    },
    {
        model: LEDGER_MODELS.apexP,
        serviceUuid: '13d63400-2c97-8004-0000-4c6564676572',
        notifyUuid: '13d63400-2c97-8004-0001-4c6564676572',
        writeUuid: '13d63400-2c97-8004-0002-4c6564676572',
        writeCmdUuid: '13d63400-2c97-8004-0003-4c6564676572',
    },
];

export function identifyLedgerUsbModel(productId: number, productName?: string): LedgerDeviceModel {
    const highByte = productId >> 8;
    if (productId === 0x0000 || highByte === 0x00) {
        if (productName?.toLowerCase().includes('blue')) return LEDGER_MODELS.blue;
    }
    if (productId === 0x0001 || highByte === 0x10) return LEDGER_MODELS.nanoS;
    if (productId === 0x0004 || highByte === 0x40) return LEDGER_MODELS.nanoX;
    if (productId === 0x0005 || highByte === 0x50) return LEDGER_MODELS.nanoSP;
    if (productId === 0x0006 || highByte === 0x60) return LEDGER_MODELS.stax;
    if (productId === 0x0007 || highByte === 0x70) return LEDGER_MODELS.flex;
    if (productId === 0x0008 || highByte === 0x80) return LEDGER_MODELS.apexP;
    if (productName?.trim()) {
        return { id: 'unknown', name: productName.trim() };
    }
    return LEDGER_MODELS.unknown;
}

export function identifyLedgerBleSpec(serviceUuid: string): LedgerBleSpec | undefined {
    const normalized = serviceUuid.toLowerCase();
    return LEDGER_BLE_SPECS.find((spec) => spec.serviceUuid === normalized);
}

export type LedgerErrorCode =
    | 'USER_REJECTED'
    | 'BLIND_SIGNING_REQUIRED'
    | 'APP_NOT_OPEN'
    | 'DEVICE_LOCKED'
    | 'INVALID_DATA'
    | 'UNSUPPORTED_MESSAGE_FORMAT'
    | 'PAYLOAD_TOO_LARGE'
    | 'PUBKEY_MISMATCH'
    | 'BUSY'
    | 'DISCONNECTED'
    | 'TIMEOUT'
    | 'PROTOCOL_ERROR'
    | 'TRANSPORT_ERROR'
    | 'DEVICE_ERROR';

export class LedgerError extends Error {
    readonly code: LedgerErrorCode;
    readonly statusWord?: number;

    constructor(code: LedgerErrorCode, message: string, statusWord?: number) {
        super(message);
        this.name = 'LedgerError';
        this.code = code;
        this.statusWord = statusWord;
    }
}

export function formatLedgerStatusWord(
    statusWord: number,
    context: 'general' | 'transaction' | 'offchain' = 'general'
): LedgerError {
    const hex = `0x${statusWord.toString(16).toUpperCase().padStart(4, '0')}`;

    switch (statusWord) {
        case 0x6985:
            return new LedgerError('USER_REJECTED', 'Action was rejected on your Ledger device.', statusWord);
        case 0x6808:
            return new LedgerError(
                'BLIND_SIGNING_REQUIRED',
                'Blind signing is required for this payload. Open Settings in the Solana app on your Ledger and enable Blind Signing, then try again.',
                statusWord
            );
        case 0x5515:
        case 0x530c:
            return new LedgerError(
                'DEVICE_LOCKED',
                'Your Ledger device is locked. Enter your PIN on the Ledger and open the Solana app.',
                statusWord
            );
        case 0x6e00:
        case 0x6d00:
        case 0x6e01:
        case 0x6511:
        case 0x6b0c:
        case 0x6700:
            return new LedgerError(
                'APP_NOT_OPEN',
                'The Solana app is not open on your Ledger device. Unlock your Ledger, open the Solana app, and try again.',
                statusWord
            );
        case 0x6a80:
            return new LedgerError(
                'INVALID_DATA',
                context === 'transaction'
                    ? 'Ledger could not parse this transaction message. Ensure your Ledger Solana app is up to date.'
                    : 'Ledger rejected the request data as invalid.',
                statusWord
            );
        case 0x6a81:
            return new LedgerError(
                'INVALID_DATA',
                context === 'offchain'
                    ? 'Ledger rejected the off-chain message header (unsupported format or invalid signer).'
                    : 'Ledger rejected the command parameters.',
                statusWord
            );
        case 0x6a82:
            return new LedgerError(
                'INVALID_DATA',
                context === 'offchain'
                    ? 'Ledger rejected the off-chain message encoding (must be valid UTF-8 / printable ASCII).'
                    : `Ledger returned invalid data error (${hex}).`,
                statusWord
            );
        case 0x6a83:
            return new LedgerError(
                'PAYLOAD_TOO_LARGE',
                'Payload exceeds the maximum size supported by the Ledger Solana app.',
                statusWord
            );
        default:
            return new LedgerError('DEVICE_ERROR', `Ledger device error (${hex}).`, statusWord);
    }
}
