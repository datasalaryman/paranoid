import { Keypair } from '@solana/web3.js';
import { getTypedSignerScheme, isTypedSignerSchemeId, type TypedSignerSchemeId } from '@/lib/typed-signer-schemes';

type KeypairFile = { secretKey: number[] } | { scheme: TypedSignerSchemeId; seed: number[] };

function isByteArray(value: unknown, length: number): value is number[] {
    return (
        Array.isArray(value) &&
        value.length === length &&
        value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    );
}

export async function parseKeypairFile(text: string): Promise<KeypairFile> {
    const parsed: unknown = JSON.parse(text);
    if (isByteArray(parsed, 64)) {
        await Keypair.fromSecretKey(new Uint8Array(parsed));
        return { secretKey: parsed };
    }
    if (parsed && typeof parsed === 'object' && 'scheme' in parsed && isTypedSignerSchemeId(parsed.scheme)) {
        const descriptor = getTypedSignerScheme(parsed.scheme);
        if (!('seed' in parsed) || !isByteArray(parsed.seed, descriptor.seedLength)) {
            throw new Error(`${descriptor.label} seed must be ${descriptor.seedLength} bytes`);
        }
        return { scheme: parsed.scheme, seed: parsed.seed };
    }
    throw new Error('Select a 64-byte Solana keypair or a typed signer JSON file with a supported scheme and seed.');
}
