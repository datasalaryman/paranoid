import { PublicKey } from '@solana/web3.js';
import {
    formatLedgerStatusWord,
    LedgerError,
    type LedgerApduTransport,
    type LedgerAppConfig,
} from '@/extension/hardware/ledger/types';

export const LEDGER_SOLANA_CLA = 0xe0;

export const LEDGER_SOLANA_INS = {
    GET_APP_CONFIG: 0x04,
    GET_PUBKEY: 0x05,
    SIGN_MESSAGE: 0x06,
    SIGN_OFFCHAIN_MESSAGE: 0x07,
} as const;

export const LEDGER_P1_NON_CONFIRM = 0x00;
export const LEDGER_P1_CONFIRM = 0x01;

export const LEDGER_P2_NONE = 0x00;
export const LEDGER_P2_EXTEND = 0x01;
export const LEDGER_P2_MORE = 0x02;

export const LEDGER_MAX_APDU_CHUNK_BYTES = 255;
export const LEDGER_MAX_OFFCHAIN_MESSAGE_BYTES = 15_312;

export const DEFAULT_LEDGER_DERIVATION_PATH = "44'/501'/0'/0'";

export type LedgerDerivationScheme = 'standard' | 'ledger-live' | 'root';

export const LEDGER_DERIVATION_SCHEMES: ReadonlyArray<{
    id: LedgerDerivationScheme;
    label: string;
    description: string;
    example: string;
}> = [
    {
        id: 'standard',
        label: "Standard (44'/501'/x'/0')",
        description: 'Phantom, Solflare, Backpack, and most Solana wallets',
        example: "44'/501'/0'/0'",
    },
    {
        id: 'ledger-live',
        label: "Ledger Live / CLI (44'/501'/x')",
        description: 'Ledger Live and Solana CLI default',
        example: "44'/501'/0'",
    },
    {
        id: 'root',
        label: "Root (44'/501')",
        description: 'Legacy root Solana derivation path',
        example: "44'/501'",
    },
];

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const INTERACTIVE_CONFIRM_TIMEOUT_MS = 120_000;

const HARDENED_OFFSET = 0x80000000;

/** 16-byte Solana Off-Chain Message signing domain: `\xffsolana offchain`. */
export const SOLANA_OFFCHAIN_MESSAGE_DOMAIN = new Uint8Array([
    0xff, 0x73, 0x6f, 0x6c, 0x61, 0x6e, 0x61, 0x20, 0x6f, 0x66, 0x66, 0x63, 0x68, 0x61, 0x69, 0x6e,
]);

export function formatDerivationPathForScheme(scheme: LedgerDerivationScheme, accountIndex: number): string {
    if (!Number.isInteger(accountIndex) || accountIndex < 0 || accountIndex >= HARDENED_OFFSET) {
        throw new LedgerError('INVALID_DATA', 'Account index must be a non-negative integer.');
    }
    switch (scheme) {
        case 'standard':
            return `44'/501'/${accountIndex}'/0'`;
        case 'ledger-live':
            return `44'/501'/${accountIndex}'`;
        case 'root':
            return "44'/501'";
    }
}

/**
 * Parses and validates a Solana BIP32-Ed25519 derivation path (e.g. `44'/501'/0'/0'` or `m/44'/501'/0'`).
 * Returns hardened uint32 indices ready for big-endian APDU serialization.
 */
export function parseDerivationPath(path: string): number[] {
    const trimmed = path.trim().replace(/^m\//i, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!trimmed) {
        throw new LedgerError('INVALID_DATA', 'Enter a BIP32 derivation path (e.g. 44\'/501\'/0\'/0\').');
    }
    const parts = trimmed.split('/');
    if (parts.length < 2 || parts.length > 5) {
        throw new LedgerError(
            'INVALID_DATA',
            `Ledger Solana derivation path must have 2 to 5 components (got ${parts.length}).`
        );
    }

    const indices: number[] = [];
    for (const part of parts) {
        const match = /^(\d+)('?)$/.exec(part.trim());
        if (!match) {
            throw new LedgerError('INVALID_DATA', `Invalid derivation path segment "${part}".`);
        }
        const value = Number(match[1]);
        const hardened = match[2] === "'";
        if (!Number.isInteger(value) || value < 0 || value >= HARDENED_OFFSET) {
            throw new LedgerError('INVALID_DATA', `Derivation path index "${part}" is out of range.`);
        }
        if (!hardened) {
            throw new LedgerError(
                'INVALID_DATA',
                `Solana Ed25519 derivation paths require hardened segments (use "${value}'" instead of "${value}").`
            );
        }
        indices.push((value | HARDENED_OFFSET) >>> 0);
    }

    return indices;
}

export function normalizeDerivationPath(path: string): string {
    const indices = parseDerivationPath(path);
    return indices.map((index) => `${(index & ~HARDENED_OFFSET) >>> 0}'`).join('/');
}

/**
 * Serializes a BIP32 path for Ledger Solana app APDUs:
 * `[numComponents (1B), ...uint32BE(index)]`.
 */
export function serializeDerivationPath(path: string): Uint8Array {
    const indices = parseDerivationPath(path);
    const bytes = new Uint8Array(1 + indices.length * 4);
    bytes[0] = indices.length;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let index = 0; index < indices.length; index += 1) {
        view.setUint32(1 + index * 4, indices[index]!, false);
    }
    return bytes;
}

export function isSolanaOffchainMessage(bytes: Uint8Array): boolean {
    if (bytes.length < SOLANA_OFFCHAIN_MESSAGE_DOMAIN.length) return false;
    for (let index = 0; index < SOLANA_OFFCHAIN_MESSAGE_DOMAIN.length; index += 1) {
        if (bytes[index] !== SOLANA_OFFCHAIN_MESSAGE_DOMAIN[index]) return false;
    }
    return true;
}

export function buildApdu(cla: number, ins: number, p1: number, p2: number, data: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (data.length > LEDGER_MAX_APDU_CHUNK_BYTES) {
        throw new LedgerError('PROTOCOL_ERROR', `Single APDU payload (${data.length} bytes) exceeds 255 bytes.`);
    }
    const apdu = new Uint8Array(5 + data.length);
    apdu[0] = cla & 0xff;
    apdu[1] = ins & 0xff;
    apdu[2] = p1 & 0xff;
    apdu[3] = p2 & 0xff;
    apdu[4] = data.length & 0xff;
    if (data.length > 0) {
        apdu.set(data, 5);
    }
    return apdu;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
    const total = arrays.reduce((sum, item) => sum + item.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const item of arrays) {
        out.set(item, offset);
        offset += item.length;
    }
    return out;
}

/**
 * Serialized APDU client for the Ledger Solana application (`app-solana`).
 * Supports USB (WebHID) and Bluetooth (Web Bluetooth) transports identically.
 */
export class LedgerSolanaClient {
    readonly #transport: LedgerApduTransport;
    #queue: Promise<unknown> = Promise.resolve();

    constructor(transport: LedgerApduTransport) {
        this.#transport = transport;
    }

    get transport(): LedgerApduTransport {
        return this.#transport;
    }

    isOpen(): boolean {
        return this.#transport.isOpen();
    }

    async open(): Promise<void> {
        await this.#transport.open();
    }

    async close(): Promise<void> {
        await this.#transport.close();
    }

    onDisconnect(listener: (reason?: string) => void): () => void {
        return this.#transport.onDisconnect(listener);
    }

    async getAppConfiguration(): Promise<LedgerAppConfig> {
        return this.#enqueue(async () => {
            const data = await this.#exchangeApdu(
                LEDGER_SOLANA_INS.GET_APP_CONFIG,
                LEDGER_P1_NON_CONFIRM,
                LEDGER_P2_NONE,
                new Uint8Array(0),
                DEFAULT_COMMAND_TIMEOUT_MS,
                'general'
            );
            if (data.length < 5) {
                throw new LedgerError(
                    'PROTOCOL_ERROR',
                    `Unexpected GET_APP_CONFIGURATION response length (${data.length} bytes).`
                );
            }
            const blindSigningEnabled = Boolean(data[0]);
            const pubKeyDisplayMode = data[1]!;
            const major = data[2]!;
            const minor = data[3]!;
            const patch = data[4]!;
            return {
                blindSigningEnabled,
                pubKeyDisplayMode,
                version: `${major}.${minor}.${patch}`,
                major,
                minor,
                patch,
            };
        });
    }

    async getAddress(
        derivationPath: string = DEFAULT_LEDGER_DERIVATION_PATH,
        options?: { confirm?: boolean }
    ): Promise<{ publicKey: Uint8Array; address: string; derivationPath: string }> {
        const normalizedPath = normalizeDerivationPath(derivationPath);
        const pathBytes = serializeDerivationPath(normalizedPath);
        const confirm = Boolean(options?.confirm);

        return this.#enqueue(async () => {
            const data = await this.#exchangeApdu(
                LEDGER_SOLANA_INS.GET_PUBKEY,
                confirm ? LEDGER_P1_CONFIRM : LEDGER_P1_NON_CONFIRM,
                LEDGER_P2_NONE,
                pathBytes,
                confirm ? INTERACTIVE_CONFIRM_TIMEOUT_MS : DEFAULT_COMMAND_TIMEOUT_MS,
                'general'
            );
            if (data.length !== 32) {
                throw new LedgerError(
                    'PROTOCOL_ERROR',
                    `Expected 32-byte Ed25519 public key from Ledger, received ${data.length} bytes.`
                );
            }
            const publicKey = new Uint8Array(data);
            const address = new PublicKey(publicKey).toBase58();
            return { publicKey, address, derivationPath: normalizedPath };
        });
    }

    async signTransaction(
        derivationPath: string,
        messageBytes: Uint8Array
    ): Promise<Uint8Array> {
        if (messageBytes.length === 0) {
            throw new LedgerError('INVALID_DATA', 'Transaction message bytes cannot be empty.');
        }
        const pathBytes = serializeDerivationPath(derivationPath);
        const payload = concatBytes(new Uint8Array([0x01]), pathBytes, messageBytes);

        return this.#enqueue(async () => {
            const signature = await this.#sendChunked(
                LEDGER_SOLANA_INS.SIGN_MESSAGE,
                LEDGER_P1_CONFIRM,
                payload,
                INTERACTIVE_CONFIRM_TIMEOUT_MS,
                'transaction'
            );
            if (signature.length !== 64) {
                throw new LedgerError(
                    'PROTOCOL_ERROR',
                    `Expected 64-byte Ed25519 signature from Ledger, received ${signature.length} bytes.`
                );
            }
            return new Uint8Array(signature);
        });
    }

    async signOffchainMessage(
        derivationPath: string,
        messageBytes: Uint8Array
    ): Promise<Uint8Array> {
        if (!isSolanaOffchainMessage(messageBytes)) {
            throw new LedgerError(
                'UNSUPPORTED_MESSAGE_FORMAT',
                'Ledger Solana app only signs off-chain messages prefixed with "\\xffsolana offchain". Raw arbitrary byte signing is blocked by Ledger firmware for security.'
            );
        }
        if (messageBytes.length > LEDGER_MAX_OFFCHAIN_MESSAGE_BYTES) {
            throw new LedgerError(
                'PAYLOAD_TOO_LARGE',
                `Off-chain message is ${messageBytes.length} bytes, exceeding Ledger's ${LEDGER_MAX_OFFCHAIN_MESSAGE_BYTES}-byte limit.`
            );
        }
        const pathBytes = serializeDerivationPath(derivationPath);
        const payload = concatBytes(new Uint8Array([0x01]), pathBytes, messageBytes);

        return this.#enqueue(async () => {
            const signature = await this.#sendChunked(
                LEDGER_SOLANA_INS.SIGN_OFFCHAIN_MESSAGE,
                LEDGER_P1_CONFIRM,
                payload,
                INTERACTIVE_CONFIRM_TIMEOUT_MS,
                'offchain'
            );
            if (signature.length !== 64) {
                throw new LedgerError(
                    'PROTOCOL_ERROR',
                    `Expected 64-byte Ed25519 signature from Ledger, received ${signature.length} bytes.`
                );
            }
            return new Uint8Array(signature);
        });
    }

    async signPayload(
        derivationPath: string,
        payloadBytes: Uint8Array,
        payloadType: 'transaction' | 'message' = 'transaction'
    ): Promise<Uint8Array> {
        if (payloadType === 'message') {
            return this.signOffchainMessage(derivationPath, payloadBytes);
        }
        return this.signTransaction(derivationPath, payloadBytes);
    }

    #enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.#queue.then(operation, operation);
        this.#queue = next.then(
            () => undefined,
            () => undefined
        );
        return next;
    }

    async #sendChunked(
        ins: number,
        p1: number,
        payload: Uint8Array,
        finalTimeoutMs: number,
        context: 'general' | 'transaction' | 'offchain'
    ): Promise<Uint8Array> {
        let offset = 0;
        let p2 = LEDGER_P2_NONE;

        while (payload.length - offset > LEDGER_MAX_APDU_CHUNK_BYTES) {
            const chunk = payload.subarray(offset, offset + LEDGER_MAX_APDU_CHUNK_BYTES);
            offset += LEDGER_MAX_APDU_CHUNK_BYTES;
            await this.#exchangeApdu(ins, p1, p2 | LEDGER_P2_MORE, chunk, DEFAULT_COMMAND_TIMEOUT_MS, context);
            p2 |= LEDGER_P2_EXTEND;
        }

        const finalChunk = payload.subarray(offset);
        return this.#exchangeApdu(ins, p1, p2, finalChunk, finalTimeoutMs, context);
    }

    async #exchangeApdu(
        ins: number,
        p1: number,
        p2: number,
        data: Uint8Array,
        timeoutMs: number,
        context: 'general' | 'transaction' | 'offchain'
    ): Promise<Uint8Array> {
        const apdu = buildApdu(LEDGER_SOLANA_CLA, ins, p1, p2, data);
        const response = await this.#transport.exchange(apdu, timeoutMs);
        if (response.length < 2) {
            throw new LedgerError('PROTOCOL_ERROR', `Truncated APDU response from Ledger (${response.length} bytes).`);
        }
        const statusWord = (response[response.length - 2]! << 8) | response[response.length - 1]!;
        if (statusWord !== 0x9000) {
            throw formatLedgerStatusWord(statusWord, context);
        }
        return response.subarray(0, response.length - 2);
    }
}
