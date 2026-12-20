import { LedgerError } from '@/extension/hardware/ledger/types';

export const LEDGER_HID_CHANNEL = 0x0101;
export const LEDGER_APDU_TAG = 0x05;
export const LEDGER_HID_PACKET_SIZE = 64;

export const LEDGER_BLE_TAG_APDU = 0x05;
export const LEDGER_BLE_TAG_MTU = 0x08;
export const LEDGER_BLE_DEFAULT_MTU = 20;
export const LEDGER_BLE_MAX_MTU = 156;

/**
 * Splits a raw ISO 7816-4 APDU into 64-byte Ledger USB HID reports.
 *
 * Frame layout:
 * - Seq 0: [channel u16 BE = 0x0101][tag = 0x05][seq u16 BE = 0][totalLen u16 BE][up to 57 bytes]
 * - Seq N: [channel u16 BE = 0x0101][tag = 0x05][seq u16 BE = N][up to 59 bytes]
 * Trailing bytes in the final packet are zero-padded to 64 bytes.
 */
export function encodeHidApduFrames(apdu: Uint8Array): Uint8Array[] {
    if (apdu.length === 0) {
        throw new LedgerError('PROTOCOL_ERROR', 'Cannot frame an empty APDU.');
    }
    if (apdu.length > 0xffff) {
        throw new LedgerError('PAYLOAD_TOO_LARGE', `APDU length (${apdu.length} bytes) exceeds 65535-byte frame limit.`);
    }

    const frames: Uint8Array[] = [];
    let offset = 0;
    let sequence = 0;

    while (sequence === 0 || offset < apdu.length) {
        const packet = new Uint8Array(LEDGER_HID_PACKET_SIZE);
        packet[0] = (LEDGER_HID_CHANNEL >> 8) & 0xff;
        packet[1] = LEDGER_HID_CHANNEL & 0xff;
        packet[2] = LEDGER_APDU_TAG;
        packet[3] = (sequence >> 8) & 0xff;
        packet[4] = sequence & 0xff;

        let headerLen = 5;
        if (sequence === 0) {
            packet[5] = (apdu.length >> 8) & 0xff;
            packet[6] = apdu.length & 0xff;
            headerLen = 7;
        }

        const chunkLen = Math.min(LEDGER_HID_PACKET_SIZE - headerLen, apdu.length - offset);
        if (chunkLen > 0) {
            packet.set(apdu.subarray(offset, offset + chunkLen), headerLen);
            offset += chunkLen;
        }

        frames.push(packet);
        sequence += 1;
    }

    return frames;
}

/**
 * Reassembles 64-byte Ledger USB HID input reports into a single response APDU.
 */
export class HidApduAssembler {
    #expectedSeq = 0;
    #totalLength = 0;
    #buffer: Uint8Array | null = null;
    #received = 0;

    reset(): void {
        this.#expectedSeq = 0;
        this.#totalLength = 0;
        this.#buffer = null;
        this.#received = 0;
    }

    push(packet: Uint8Array): Uint8Array | null {
        if (packet.length < 5) return null;

        const channel = (packet[0]! << 8) | packet[1]!;
        if (channel !== LEDGER_HID_CHANNEL) return null;

        const tag = packet[2]!;
        if (tag !== LEDGER_APDU_TAG) return null;

        const seq = (packet[3]! << 8) | packet[4]!;
        if (seq !== this.#expectedSeq) {
            this.reset();
            throw new LedgerError(
                'PROTOCOL_ERROR',
                `Out-of-order HID packet from Ledger (expected seq ${this.#expectedSeq}, got ${seq}).`
            );
        }

        let dataOffset = 5;
        if (seq === 0) {
            if (packet.length < 7) {
                this.reset();
                throw new LedgerError('PROTOCOL_ERROR', 'Truncated initial HID frame from Ledger.');
            }
            this.#totalLength = (packet[5]! << 8) | packet[6]!;
            this.#buffer = new Uint8Array(this.#totalLength);
            this.#received = 0;
            dataOffset = 7;
        }

        if (!this.#buffer) {
            this.reset();
            throw new LedgerError('PROTOCOL_ERROR', 'Received continuation HID frame without initial header.');
        }

        const remaining = this.#totalLength - this.#received;
        const available = Math.min(packet.length - dataOffset, remaining);
        if (available > 0) {
            this.#buffer.set(packet.subarray(dataOffset, dataOffset + available), this.#received);
            this.#received += available;
        }

        this.#expectedSeq += 1;

        if (this.#received >= this.#totalLength) {
            const complete = this.#buffer;
            this.reset();
            return complete;
        }

        return null;
    }
}

/**
 * Builds the 5-byte Ledger BLE MTU negotiation request frame (`08 00 00 00 00`).
 */
export function encodeBleMtuRequest(): Uint8Array {
    return new Uint8Array([LEDGER_BLE_TAG_MTU, 0x00, 0x00, 0x00, 0x00]);
}

/**
 * Parses a Ledger BLE MTU negotiation reply frame (`08 00 00 00 01 <mtu>` or `08 00 00 00 00 <mtu>`).
 */
export function parseBleMtuResponse(packet: Uint8Array): number | null {
    if (packet.length < 6 || packet[0] !== LEDGER_BLE_TAG_MTU) return null;
    const rawMtu = packet[5]!;
    if (rawMtu < LEDGER_BLE_DEFAULT_MTU) return LEDGER_BLE_DEFAULT_MTU;
    return Math.min(rawMtu, LEDGER_BLE_MAX_MTU);
}

/**
 * Splits a raw ISO 7816-4 APDU into Ledger BLE GATT frames for the negotiated MTU.
 *
 * Frame layout (no 2-byte HID channel prefix):
 * - Seq 0: [tag = 0x05][seq u16 BE = 0][totalLen u16 BE][up to (mtu - 5) bytes]
 * - Seq N: [tag = 0x05][seq u16 BE = N][up to (mtu - 3) bytes]
 */
export function encodeBleApduFrames(apdu: Uint8Array, mtu = LEDGER_BLE_DEFAULT_MTU): Uint8Array[] {
    if (apdu.length === 0) {
        throw new LedgerError('PROTOCOL_ERROR', 'Cannot frame an empty APDU.');
    }
    if (apdu.length > 0xffff) {
        throw new LedgerError('PAYLOAD_TOO_LARGE', `APDU length (${apdu.length} bytes) exceeds 65535-byte frame limit.`);
    }

    const effectiveMtu = Math.max(LEDGER_BLE_DEFAULT_MTU, Math.min(LEDGER_BLE_MAX_MTU, Math.floor(mtu)));
    const frames: Uint8Array[] = [];
    let offset = 0;
    let sequence = 0;

    while (sequence === 0 || offset < apdu.length) {
        const headerLen = sequence === 0 ? 5 : 3;
        const maxData = effectiveMtu - headerLen;
        const chunkLen = Math.min(maxData, apdu.length - offset);
        const frame = new Uint8Array(headerLen + chunkLen);

        frame[0] = LEDGER_BLE_TAG_APDU;
        frame[1] = (sequence >> 8) & 0xff;
        frame[2] = sequence & 0xff;
        if (sequence === 0) {
            frame[3] = (apdu.length >> 8) & 0xff;
            frame[4] = apdu.length & 0xff;
        }
        if (chunkLen > 0) {
            frame.set(apdu.subarray(offset, offset + chunkLen), headerLen);
            offset += chunkLen;
        }

        frames.push(frame);
        sequence += 1;
    }

    return frames;
}

/**
 * Reassembles Ledger BLE GATT notification frames into a single response APDU.
 */
export class BleApduAssembler {
    #expectedSeq = 0;
    #totalLength = 0;
    #buffer: Uint8Array | null = null;
    #received = 0;

    reset(): void {
        this.#expectedSeq = 0;
        this.#totalLength = 0;
        this.#buffer = null;
        this.#received = 0;
    }

    push(packet: Uint8Array): Uint8Array | null {
        if (packet.length < 3) return null;
        if (packet[0] !== LEDGER_BLE_TAG_APDU) return null;

        const seq = (packet[1]! << 8) | packet[2]!;
        if (seq !== this.#expectedSeq) {
            this.reset();
            throw new LedgerError(
                'PROTOCOL_ERROR',
                `Out-of-order BLE frame from Ledger (expected seq ${this.#expectedSeq}, got ${seq}).`
            );
        }

        let dataOffset = 3;
        if (seq === 0) {
            if (packet.length < 5) {
                this.reset();
                throw new LedgerError('PROTOCOL_ERROR', 'Truncated initial BLE frame from Ledger.');
            }
            this.#totalLength = (packet[3]! << 8) | packet[4]!;
            this.#buffer = new Uint8Array(this.#totalLength);
            this.#received = 0;
            dataOffset = 5;
        }

        if (!this.#buffer) {
            this.reset();
            throw new LedgerError('PROTOCOL_ERROR', 'Received continuation BLE frame without initial header.');
        }

        const remaining = this.#totalLength - this.#received;
        const available = Math.min(packet.length - dataOffset, remaining);
        if (available > 0) {
            this.#buffer.set(packet.subarray(dataOffset, dataOffset + available), this.#received);
            this.#received += available;
        }

        this.#expectedSeq += 1;

        if (this.#received >= this.#totalLength) {
            const complete = this.#buffer;
            this.reset();
            return complete;
        }

        return null;
    }
}
