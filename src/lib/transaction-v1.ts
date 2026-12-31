import {
    address,
    blockhash,
    decompileTransactionMessage,
    getCompiledTransactionMessageDecoder,
    getCompiledTransactionMessageEncoder,
    getTransactionDecoder,
    getTransactionEncoder,
    partiallySignTransaction,
    type SignatureBytes,
    type Transaction as KitTransaction,
    type TransactionMessageBytes,
    type TransactionPartialSigner,
    type TransactionWithLifetime,
    type TransactionWithinSizeLimit,
} from '@solana/kit';
import { MessageV1, PublicKey, VersionedTransaction } from '@solana/web3.js';

function messageView(bytes: TransactionMessageBytes): MessageV1 {
    const compiled = getCompiledTransactionMessageDecoder().decode(bytes);
    if (compiled.version !== 1) throw new Error('Expected a V1 message');
    const encoded = getCompiledTransactionMessageEncoder().encode(compiled);
    if (encoded.length !== bytes.length || encoded.some((byte, index) => byte !== bytes[index])) {
        throw new Error('Invalid V1 message encoding');
    }
    const decoded = decompileTransactionMessage(compiled);
    if (decoded.version !== 1) throw new Error('Expected a V1 message');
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

/** Wire-format boundary: preserves canonical V1 message bytes and Kit signing semantics. */
export class V1Transaction extends VersionedTransaction {
    #messageBytes: TransactionMessageBytes;

    constructor(bytes: Uint8Array) {
        if (bytes[0] !== 0x81) throw new Error('Expected a V1 transaction');
        if (bytes.length > 4096) throw new Error('V1 transaction exceeds 4096 bytes');
        const transaction = getTransactionDecoder().decode(bytes);
        const message = messageView(transaction.messageBytes);
        const signatures = message.staticAccountKeys
            .slice(0, message.header.numRequiredSignatures)
            .map((key) => new Uint8Array(transaction.signatures[address(key.toBase58())] ?? new Uint8Array(64)));
        super(message, signatures);
        this.#messageBytes = transaction.messageBytes;
        // Reject non-canonical/trailing bytes rather than silently signing a different payload.
        const encoded = this.serialize();
        if (encoded.length !== bytes.length || encoded.some((byte, index) => byte !== bytes[index])) {
            throw new Error('Invalid V1 transaction encoding');
        }
    }

    get messageBytes(): Uint8Array {
        return new Uint8Array(this.#messageBytes);
    }

    static override deserialize(bytes: Uint8Array): V1Transaction {
        return new V1Transaction(bytes);
    }

    get config() {
        const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(this.#messageBytes));
        if (message.version !== 1) throw new Error('Expected a V1 message');
        return message.config ?? {};
    }

    #asKitTransaction(): KitTransaction {
        const signatures: KitTransaction['signatures'] = {};
        this.message.staticAccountKeys.slice(0, this.message.header.numRequiredSignatures).forEach((key, index) => {
            const signature = this.signatures[index]!;
            signatures[address(key.toBase58())] = signature.some((byte) => byte !== 0)
                ? (signature as SignatureBytes)
                : null;
        });
        return { messageBytes: this.#messageBytes, signatures };
    }

    override serialize(): Uint8Array {
        return new Uint8Array(getTransactionEncoder().encode(this.#asKitTransaction()));
    }

    async signWithKeyPairs(keys: CryptoKeyPair[]): Promise<void> {
        const signed = await partiallySignTransaction(keys, this.#asKitTransaction());
        this.signatures = this.message.staticAccountKeys
            .slice(0, this.message.header.numRequiredSignatures)
            .map((key) => new Uint8Array(signed.signatures[address(key.toBase58())] ?? new Uint8Array(64)));
    }

    override async sign(signers: Array<TransactionPartialSigner>): Promise<void> {
        const signerKeys = this.message.staticAccountKeys.slice(0, this.message.header.numRequiredSignatures);
        const required = new Set<string>(signerKeys.map((key) => key.toBase58()));
        for (const signer of signers) {
            if (!required.has(signer.address)) {
                throw new Error(`Cannot sign with non signer key ${signer.address}`);
            }
        }
        const kitTransaction = this.#asKitTransaction() as KitTransaction &
            TransactionWithinSizeLimit &
            TransactionWithLifetime;
        const merged = { ...kitTransaction.signatures };
        for (const signer of signers) {
            const [signatureDictionary] = await signer.signTransactions([kitTransaction]);
            if (signatureDictionary) {
                for (const [signerAddress, signature] of Object.entries(signatureDictionary)) {
                    if (signature && required.has(signerAddress)) {
                        merged[address(signerAddress)] = signature;
                    }
                }
            }
        }
        this.signatures = signerKeys.map(
            (key) => new Uint8Array(merged[address(key.toBase58())] ?? new Uint8Array(64))
        );
    }

    replaceRecentBlockhash(value: string): void {
        const compiled = getCompiledTransactionMessageDecoder().decode(this.#messageBytes);
        this.#messageBytes = getCompiledTransactionMessageEncoder().encode({
            ...compiled,
            lifetimeToken: blockhash(value),
        }) as TransactionMessageBytes;
        this.message = messageView(this.#messageBytes);
        this.signatures = this.signatures.map(() => new Uint8Array(64));
    }
}
