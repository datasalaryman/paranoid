import {
    address,
    blockhash,
    decompileTransactionMessage,
    getCompiledTransactionMessageDecoder,
    getCompiledTransactionMessageEncoder,
    getSignatureFromTransaction,
    partiallySignTransaction,
    type ReadonlyUint8Array,
    type SignatureBytes,
    type Transaction as KitTransaction,
    type TransactionMessageBytes,
    type TransactionPartialSigner,
    type TransactionWithLifetime,
    type TransactionWithinSizeLimit,
    type V1TransactionConfig,
} from '@solana/kit';
import {
    DEFAULT_TRANSACTION_V2_SIZE_LIMIT,
    MessageV1,
    MlDsa44Keypair,
    PublicKey,
    TRANSACTION_V2_SIZE_LIMITS,
    TransactionInstruction,
    TransactionV2,
    VersionedTransaction,
    type TransactionV2SizeLimit,
} from '@solana/web3.js';
import {
    createTypedTransactionSigner,
    decodeTypedSignatureParts,
    ED25519_SIGNATURE_LENGTH,
    ED25519_TYPED_SIGNATURE_LENGTH,
    ED25519_WIRE_SCHEME,
    getWireTypedSignatureLength,
    verifyTypedSignatureEntry,
    type SignerScheme,
    type TypedSignerKeyMaterial,
} from '@/lib/typed-signer-schemes';

const V2_VERSION_BYTE = 0x82;
const MAX_V2_TRANSACTION_BYTES = Math.max(...TRANSACTION_V2_SIZE_LIMITS);
const EMPTY_ED25519_TYPED_SIGNATURE = new Uint8Array(ED25519_TYPED_SIGNATURE_LENGTH);

export type V2TransactionSignerInput = TransactionPartialSigner | TypedSignerKeyMaterial | MlDsa44Keypair;

function messageView(bytes: TransactionMessageBytes): MessageV1 {
    const compiled = getCompiledTransactionMessageDecoder().decode(bytes);
    if (compiled.version !== 2) throw new Error('Expected a V2 message');
    const encoded = getCompiledTransactionMessageEncoder().encode(compiled);
    if (encoded.length !== bytes.length || encoded.some((byte, index) => byte !== bytes[index])) {
        throw new Error('Invalid V2 message encoding');
    }
    const decoded = decompileTransactionMessage(compiled);
    if (decoded.version !== 2) throw new Error('Expected a V2 message');
    const config = decoded.config ?? {};
    const transactionConfig =
        config.computeUnitLimit !== undefined ||
        config.loadedAccountsDataSizeLimit !== undefined ||
        config.heapSize !== undefined ||
        config.priorityFeeLamports !== undefined
            ? {
                  ...(config.computeUnitLimit !== undefined ? { computeUnitLimit: config.computeUnitLimit } : {}),
                  ...(config.loadedAccountsDataSizeLimit !== undefined
                      ? { loadedAccountsDataSizeLimit: config.loadedAccountsDataSizeLimit }
                      : {}),
                  ...(config.heapSize !== undefined ? { heapSize: config.heapSize } : {}),
                  ...(config.priorityFeeLamports !== undefined
                      ? { priorityFeeLamports: config.priorityFeeLamports }
                      : {}),
              }
            : undefined;
    return new MessageV1({
        header: {
            numRequiredSignatures: compiled.header.numSignerAccounts,
            numReadonlySignedAccounts: compiled.header.numReadonlySignerAccounts,
            numReadonlyUnsignedAccounts: compiled.header.numReadonlyNonSignerAccounts,
        },
        staticAccountKeys: compiled.staticAccounts.map((key) => new PublicKey(key)),
        recentBlockhash: blockhash(compiled.lifetimeToken),
        compiledInstructions: compiled.instructionHeaders.map((header, index) => ({
            programIdIndex: header.programAccountIndex,
            accountKeyIndexes: [...compiled.instructionPayloads[index]!.instructionAccountIndices],
            data: new Uint8Array(compiled.instructionPayloads[index]!.instructionData),
        })),
        transactionConfig,
    });
}

function isZeroSignature(bytes: Uint8Array): boolean {
    return bytes.length === ED25519_SIGNATURE_LENGTH && bytes.every((byte) => byte === 0);
}

function encodeSignatureSlotForWire(signature: Uint8Array): Uint8Array {
    if (isZeroSignature(signature)) {
        return EMPTY_ED25519_TYPED_SIGNATURE;
    }
    if (signature.length === ED25519_SIGNATURE_LENGTH) {
        const wire = new Uint8Array(ED25519_TYPED_SIGNATURE_LENGTH);
        wire[0] = ED25519_WIRE_SCHEME;
        wire.set(signature, 1);
        return wire;
    }
    // Validate against the active typed-signature scheme registry before writing to wire.
    decodeTypedSignatureParts(signature);
    return signature;
}

function decodeV2WireTransaction(bytes: Uint8Array): {
    messageBytes: TransactionMessageBytes;
    message: MessageV1;
    signatures: Uint8Array[];
} {
    const [compiledMessage, messageEnd] = getCompiledTransactionMessageDecoder().read(bytes, 0);
    if (compiledMessage.version !== 2) throw new Error('Expected a V2 message');
    const messageBytes = bytes.slice(0, messageEnd) as unknown as TransactionMessageBytes;
    const message = messageView(messageBytes);
    const numSignatures = message.header.numRequiredSignatures;
    const signatures: Uint8Array[] = [];
    let offset = messageEnd;
    for (let i = 0; i < numSignatures; i++) {
        if (offset >= bytes.length) {
            throw new Error(`Missing typed signature at index ${i}`);
        }
        const wireScheme = bytes[offset]!;
        const entryLength = getWireTypedSignatureLength(wireScheme);
        if (offset + entryLength > bytes.length) {
            throw new Error(`Truncated typed signature at index ${i}`);
        }
        if (wireScheme === ED25519_WIRE_SCHEME) {
            // Store Ed25519 signatures as 64-byte raw signatures (zeroes when missing), matching Kit.
            signatures.push(bytes.slice(offset + 1, offset + entryLength));
        } else {
            signatures.push(bytes.slice(offset, offset + entryLength));
        }
        offset += entryLength;
    }
    if (offset !== bytes.length) {
        throw new Error(`Found ${bytes.length - offset} unexpected trailing bytes after typed signatures`);
    }
    return { messageBytes, message, signatures };
}

function isTypedSignerMaterial(signer: V2TransactionSignerInput): signer is TypedSignerKeyMaterial {
    return (
        typeof signer === 'object' &&
        signer !== null &&
        'wireId' in signer &&
        'bump' in signer &&
        'publicKey' in signer &&
        'sign' in signer
    );
}

/**
 * Scheme-agnostic wire-format boundary for SIMD-0759 v2 transactions (`0x82`).
 * Supports Ed25519 (`0x00`) and any typed signature scheme registered in `typed-signer-schemes`.
 */
export class V2Transaction extends VersionedTransaction {
    #messageBytes: TransactionMessageBytes;
    #sizeLimit: TransactionV2SizeLimit;

    constructor(
        bytes: Uint8Array,
        sizeLimit: TransactionV2SizeLimit = MAX_V2_TRANSACTION_BYTES as TransactionV2SizeLimit
    ) {
        if (bytes[0] !== V2_VERSION_BYTE) throw new Error('Expected a V2 transaction');
        if (!TRANSACTION_V2_SIZE_LIMITS.includes(sizeLimit)) {
            throw new Error(`Invalid V2 transaction size limit: ${sizeLimit}`);
        }
        if (bytes.length > sizeLimit) throw new Error(`V2 transaction exceeds ${sizeLimit} bytes`);
        const { messageBytes, message, signatures } = decodeV2WireTransaction(bytes);
        super(message, signatures);
        this.#messageBytes = messageBytes;
        this.#sizeLimit = sizeLimit;
        // Reject non-canonical encodings rather than silently signing a different payload.
        const encoded = this.serialize();
        if (encoded.length !== bytes.length || encoded.some((byte, index) => byte !== bytes[index])) {
            throw new Error('Invalid V2 transaction encoding');
        }
    }

    override get version(): 2 {
        return 2;
    }

    get sizeLimit(): TransactionV2SizeLimit {
        return this.#sizeLimit;
    }

    get messageBytes(): Uint8Array {
        return new Uint8Array(this.#messageBytes);
    }

    /**
     * BLAKE3 v2 transaction ID (64 lowercase hex characters) computed over `"solana-tx-message-v1" || messageBytes`.
     */
    get id(): string {
        const feePayer = this.message.staticAccountKeys[0];
        if (!feePayer) throw new Error('V2 transaction has no fee payer');
        return getSignatureFromTransaction({
            messageBytes: this.#messageBytes,
            signatures: { [address(feePayer.toBase58())]: new Uint8Array(ED25519_SIGNATURE_LENGTH) as SignatureBytes },
        });
    }

    get config(): V1TransactionConfig {
        const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(this.#messageBytes));
        if (message.version !== 2) throw new Error('Expected a V2 message');
        return message.config ?? {};
    }

    get typedSignatures(): Array<{ address: string; scheme: SignerScheme | null; bytes: Uint8Array | null }> {
        const signerKeys = this.message.staticAccountKeys.slice(0, this.message.header.numRequiredSignatures);
        return signerKeys.map((key, index) => {
            const signature = this.signatures[index]!;
            if (isZeroSignature(signature)) {
                return { address: key.toBase58(), scheme: null, bytes: null };
            }
            const parts = decodeTypedSignatureParts(signature);
            return { address: key.toBase58(), scheme: parts.scheme, bytes: new Uint8Array(signature) };
        });
    }

    static override deserialize(bytes: Uint8Array): V2Transaction {
        return new V2Transaction(bytes);
    }

    static create(opts: {
        feePayer: PublicKey;
        recentBlockhash: string;
        instructions: TransactionInstruction[];
        config?: V1TransactionConfig;
        sizeLimit?: TransactionV2SizeLimit;
    }): V2Transaction {
        const sizeLimit = opts.sizeLimit ?? DEFAULT_TRANSACTION_V2_SIZE_LIMIT;
        const tx = new TransactionV2({
            feePayer: opts.feePayer,
            recentBlockhash: blockhash(opts.recentBlockhash),
            sizeLimit,
        });
        if (opts.config) tx.setConfig(opts.config);
        tx.add(...opts.instructions);
        return new V2Transaction(tx.serialize({ requireAllSignatures: false }), sizeLimit);
    }

    #asKitTransaction(): KitTransaction {
        const signatures: Record<string, ReadonlyUint8Array | null> = {};
        this.message.staticAccountKeys.slice(0, this.message.header.numRequiredSignatures).forEach((key, index) => {
            const signature = this.signatures[index]!;
            const signerAddress = address(key.toBase58());
            signatures[signerAddress] = isZeroSignature(signature) ? null : signature;
        });
        return { messageBytes: this.#messageBytes, signatures } as KitTransaction;
    }

    override serialize(): Uint8Array {
        const wireEntries = this.signatures.map(encodeSignatureSlotForWire);
        const totalLength = wireEntries.reduce((sum, entry) => sum + entry.length, this.#messageBytes.length);
        if (totalLength > this.#sizeLimit) {
            throw new Error(`V2 transaction exceeds ${this.#sizeLimit} bytes`);
        }
        const wire = new Uint8Array(totalLength);
        wire.set(this.#messageBytes, 0);
        let offset = this.#messageBytes.length;
        for (const entry of wireEntries) {
            wire.set(entry, offset);
            offset += entry.length;
        }
        return wire;
    }

    async signWithKeyPairs(keys: CryptoKeyPair[]): Promise<void> {
        const signed = await partiallySignTransaction(keys, this.#asKitTransaction());
        this.#applySignatures(signed.signatures);
    }

    override async sign(signers: Array<V2TransactionSignerInput>): Promise<void> {
        const signerKeys = this.message.staticAccountKeys.slice(0, this.message.header.numRequiredSignatures);
        const required = new Set<string>(signerKeys.map((key) => key.toBase58()));
        const kitSigners: TransactionPartialSigner[] = signers.map((signer) => {
            const adapted =
                signer instanceof MlDsa44Keypair || isTypedSignerMaterial(signer)
                    ? createTypedTransactionSigner(signer)
                    : signer;
            if (!required.has(adapted.address)) {
                throw new Error(`Cannot sign with non signer key ${adapted.address}`);
            }
            return adapted;
        });
        const kitTransaction = this.#asKitTransaction() as KitTransaction &
            TransactionWithinSizeLimit &
            TransactionWithLifetime;
        const merged: Record<string, ReadonlyUint8Array | null> = { ...kitTransaction.signatures };
        for (const signer of kitSigners) {
            const [signatureDictionary] = await signer.signTransactions([kitTransaction]);
            if (signatureDictionary) {
                for (const [signerAddress, signature] of Object.entries(signatureDictionary)) {
                    if (signature && required.has(signerAddress)) {
                        merged[address(signerAddress)] = signature;
                    }
                }
            }
        }
        this.#applySignatures(merged);
        // Validate size limit and scheme framing after attaching signatures.
        this.serialize();
    }

    async verifySignatures(requireAllSignatures = true): Promise<boolean> {
        const signerKeys = this.message.staticAccountKeys.slice(0, this.message.header.numRequiredSignatures);
        for (const [index, signerKey] of signerKeys.entries()) {
            const signature = this.signatures[index];
            if (!signature || isZeroSignature(signature)) {
                if (requireAllSignatures) return false;
                continue;
            }
            if (!(await verifyTypedSignatureEntry(signature, this.#messageBytes, signerKey))) {
                return false;
            }
        }
        return true;
    }

    replaceRecentBlockhash(value: string): void {
        const compiled = getCompiledTransactionMessageDecoder().decode(this.#messageBytes);
        this.#messageBytes = getCompiledTransactionMessageEncoder().encode({
            ...compiled,
            lifetimeToken: blockhash(value),
        }) as TransactionMessageBytes;
        this.message = messageView(this.#messageBytes);
        this.signatures = this.signatures.map(() => new Uint8Array(ED25519_SIGNATURE_LENGTH));
    }

    #applySignatures(signatures: Readonly<Record<string, ReadonlyUint8Array | null>>): void {
        const signerKeys = this.message.staticAccountKeys.slice(0, this.message.header.numRequiredSignatures);
        this.signatures = signerKeys.map((key) => {
            const sig = signatures[address(key.toBase58())];
            return sig ? new Uint8Array(sig) : new Uint8Array(ED25519_SIGNATURE_LENGTH);
        });
    }
}
