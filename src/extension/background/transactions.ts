import { blockhash, signBytes } from '@solana/kit';
import { Connection, PublicKey, Transaction, VersionedTransaction, type ParsedInnerInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import { bytesToBase64 } from '@/extension/hardware/unruggable/protocol';
import { formatSignerScheme } from '@/extension/shared/format';
import type { InstructionTreeNode, SolBalanceChange, TransactionReview } from '@/extension/shared/messages';
import {
    createExternalEd25519KitSigner,
    isGeneratedWalletSigner,
    isHardwareWalletSigner,
    isTypedWalletSigner,
    signMessageBytes,
    type WalletSigner,
} from '@/extension/shared/signer';
import type { ActiveRpc } from '@/extension/storage/rpcs';
import { deserializeTransaction } from '@/lib/solana';
import { V1Transaction } from '@/lib/transaction-v1';
import { V2Transaction } from '@/lib/transaction-v2';
import { createTypedTransactionSigner } from '@/lib/typed-signer-schemes';

type TransactionInnerInstruction =
    ParsedInnerInstruction['instructions'][number] | { programIdIndex: number; data: string };

type TransactionInnerInstructionGroup = {
    index: number;
    instructions: TransactionInnerInstruction[];
};

export function deserialize(bytes: number[]): Transaction | VersionedTransaction {
    return deserializeTransaction(new Uint8Array(bytes));
}

export async function serialize(transaction: Transaction | VersionedTransaction): Promise<Uint8Array> {
    return 'version' in transaction
        ? transaction.serialize()
        : new Uint8Array(await transaction.serialize({ requireAllSignatures: false, verifySignatures: false }));
}

export function transactionMessageBytes(transaction: Transaction | VersionedTransaction): Uint8Array {
    return transaction instanceof V2Transaction || transaction instanceof V1Transaction
        ? transaction.messageBytes
        : 'version' in transaction
          ? transaction.message.serialize()
          : transaction.serializeMessage();
}

export async function sign(transaction: Transaction | VersionedTransaction, signer: WalletSigner): Promise<void> {
    if (isTypedWalletSigner(signer)) {
        if (!(transaction instanceof V2Transaction)) {
            throw new Error(
                `${formatSignerScheme(signer.scheme)} typed signer ${signer.address.toBase58()} can only sign v2 transactions`
            );
        }
        await transaction.sign([
            createTypedTransactionSigner({
                wireId: signer.wireId,
                address: signer.address,
                bump: signer.bump,
                publicKey: signer.signerPublicKey,
                sign: (message) => signMessageBytes(message, signer),
            }),
        ]);
        return;
    }
    if (isHardwareWalletSigner(signer)) {
        const signature = await signMessageBytes(transactionMessageBytes(transaction), signer);
        if (transaction instanceof V2Transaction || transaction instanceof V1Transaction) {
            await transaction.sign([createExternalEd25519KitSigner(signer.publicKey, signature)]);
        } else {
            transaction.addSignature(signer.publicKey, signature);
        }
        return;
    }
    if (isGeneratedWalletSigner(signer)) {
        if (transaction instanceof V2Transaction || transaction instanceof V1Transaction) {
            await transaction.signWithKeyPairs([signer.keyPair]);
        } else if ('version' in transaction) {
            const signature = new Uint8Array(
                await signBytes(signer.keyPair.privateKey, transaction.message.serialize())
            );
            transaction.addSignature(signer.publicKey, signature);
        } else {
            const signature = new Uint8Array(
                await signBytes(signer.keyPair.privateKey, transaction.serializeMessage())
            );
            transaction.addSignature(signer.publicKey, signature);
        }
        return;
    }
    if ('version' in transaction) await transaction.sign([signer]);
    else await transaction.partialSign(signer);
}

export function recentBlockhash(transaction: Transaction | VersionedTransaction): string {
    const value = 'version' in transaction ? transaction.message.recentBlockhash : transaction.recentBlockhash;
    if (!value) throw new Error('Saved transaction does not have a recent blockhash');
    return value;
}

export function requiredSignerCount(transaction: Transaction | VersionedTransaction): number {
    return 'version' in transaction
        ? transaction.message.header.numRequiredSignatures
        : transaction.compileMessage().header.numRequiredSignatures;
}

export function replaceRecentBlockhash(transaction: Transaction | VersionedTransaction, value: string): void {
    if (transaction instanceof V2Transaction || transaction instanceof V1Transaction) {
        transaction.replaceRecentBlockhash(value);
    } else if ('version' in transaction) {
        transaction.message.recentBlockhash = blockhash(value);
        transaction.signatures = transaction.signatures.map((signature) => new Uint8Array(signature.length));
    } else {
        transaction.recentBlockhash = blockhash(value);
        transaction.signatures.forEach((signature) => (signature.signature = null));
    }
}

export function transactionMessageBase64(transaction: Transaction | VersionedTransaction): string {
    return bytesToBase64(transactionMessageBytes(transaction));
}

export async function reviewTransaction(
    transaction: Transaction | VersionedTransaction,
    rpc: ActiveRpc,
    connection: Connection | null,
    simulate = true
): Promise<Omit<TransactionReview, 'title'>> {
    const lines = transactionLines(transaction, rpc.name);
    if (!connection) lines.push('Sign Only: cluster is not checked. Transaction is not simulated or broadcast.');
    else if (!simulate) lines.push('Batch signing: transactions are not simulated.');
    const details =
        connection && simulate
            ? await simulateTransactionDetails(connection, transaction)
            : {
                  instructionTree: buildInstructionTree(
                      transaction,
                      'version' in transaction
                          ? transaction.message.staticAccountKeys
                          : transaction.compileMessage().accountKeys,
                      []
                  ),
              };
    return {
        lines,
        ...details,
        transactionMessage: transactionMessageBase64(transaction),
        requiredSignerCount: requiredSignerCount(transaction),
    };
}

export function transactionLines(transaction: Transaction | VersionedTransaction, rpcName: string): string[] {
    const lines = [`Network: Solana ${rpcName}`];
    if ('version' in transaction) {
        lines.push(`Version: ${transaction.version}`);
        if (transaction instanceof V2Transaction) {
            const config = transaction.config;
            lines.push(
                `Transaction ID: ${transaction.id}`,
                `Compute unit limit: ${config.computeUnitLimit ?? 0} CU`,
                `Loaded accounts data size limit: ${config.loadedAccountsDataSizeLimit ?? 0} bytes`,
                `Heap size: ${config.heapSize ?? 32768} bytes`,
                `Priority fee (total): ${config.priorityFeeLamports ?? 0n} lamports`,
                'V2 resources come from the message config. ComputeBudget instructions have no effect.'
            );
        } else if (transaction instanceof V1Transaction) {
            const config = transaction.config;
            lines.push(
                `Compute unit limit: ${config.computeUnitLimit ?? 0} CU`,
                `Loaded accounts data size limit: ${config.loadedAccountsDataSizeLimit ?? 0} bytes`,
                `Heap size: ${config.heapSize ?? 32768} bytes`,
                `Priority fee (total): ${config.priorityFeeLamports ?? 0n} lamports`,
                'V1 resources come from the message config. ComputeBudget instructions have no effect.'
            );
        }
        lines.push(`Instructions: ${transaction.message.compiledInstructions.length}`);
        for (const instruction of transaction.message.compiledInstructions) {
            lines.push(
                `Program: ${transaction.message.staticAccountKeys[instruction.programIdIndex]?.toBase58() || 'lookup table'}`
            );
        }
    } else {
        lines.push('Version: legacy');
        lines.push(`Instructions: ${transaction.instructions.length}`);
        transaction.instructions.forEach((instruction) => lines.push(`Program: ${instruction.programId.toBase58()}`));
    }
    return lines;
}

export async function simulateTransactionDetails(
    connection: Connection,
    transaction: Transaction | VersionedTransaction
): Promise<{ balanceChanges: SolBalanceChange[]; instructionTree: InstructionTreeNode[] }> {
    const accountKeys = await transactionAccountKeys(connection, transaction);
    const addresses = accountKeys.map((key) => key.toBase58());
    const simulatedTransaction =
        transaction instanceof VersionedTransaction
            ? transaction
            : new VersionedTransaction(transaction.compileMessage());
    const [before, simulation] = await Promise.all([
        connection.getMultipleAccountsInfo(accountKeys, 'confirmed'),
        connection.simulateTransaction(simulatedTransaction, {
            commitment: 'confirmed',
            sigVerify: false,
            innerInstructions: true,
            accounts: { encoding: 'base64', addresses },
        }),
    ]);
    if (simulation.value.err) throw new Error(`Simulation failed: ${JSON.stringify(simulation.value.err)}`);
    if (!simulation.value.accounts) throw new Error('Simulation did not return account balances');
    return {
        balanceChanges: calculateSolBalanceChanges(
            addresses,
            before.map((account) => account?.lamports ?? null),
            simulation.value.accounts.map((account) => account?.lamports ?? null)
        ),
        instructionTree: buildInstructionTree(transaction, accountKeys, simulation.value.innerInstructions ?? []),
    };
}

export function buildInstructionTree(
    transaction: Transaction | VersionedTransaction,
    accountKeys: PublicKey[],
    innerInstructionGroups: TransactionInnerInstructionGroup[]
): InstructionTreeNode[] {
    const innerByOuterIndex = new Map(innerInstructionGroups.map((group) => [group.index, group.instructions]));
    const outerInstructions =
        transaction instanceof VersionedTransaction
            ? transaction.message.compiledInstructions.map((instruction) => ({
                  programId: accountKeys[instruction.programIdIndex]?.toBase58() ?? 'Unknown',
                  data: [...instruction.data],
              }))
            : transaction.instructions.map((instruction) => ({
                  programId: instruction.programId.toBase58(),
                  data: [...instruction.data],
              }));

    return outerInstructions.map((instruction, index) => ({
        ...instruction,
        innerInstructions: (innerByOuterIndex.get(index) ?? []).map((innerInstruction) => ({
            programId:
                'programId' in innerInstruction
                    ? innerInstruction.programId.toBase58()
                    : (accountKeys[innerInstruction.programIdIndex]?.toBase58() ?? 'Unknown'),
            data: 'data' in innerInstruction ? [...bs58.decode(innerInstruction.data)] : [],
            instructionName:
                'parsed' in innerInstruction && typeof innerInstruction.parsed?.type === 'string'
                    ? formatInstructionName(innerInstruction.parsed.type)
                    : undefined,
            innerInstructions: [],
        })),
    }));
}

export function calculateSolBalanceChanges(
    addresses: string[],
    beforeLamports: Array<number | bigint | null>,
    afterLamports: Array<number | bigint | null>
): SolBalanceChange[] {
    if (addresses.length !== beforeLamports.length || addresses.length !== afterLamports.length) {
        throw new Error('Simulation returned an unexpected number of accounts');
    }
    return addresses.map((address, index) => ({
        address,
        lamports: Number(BigInt(afterLamports[index] ?? 0) - BigInt(beforeLamports[index] ?? 0)),
    }));
}

async function transactionAccountKeys(
    connection: Connection,
    transaction: Transaction | VersionedTransaction
): Promise<PublicKey[]> {
    if (!('version' in transaction)) return transaction.compileMessage().accountKeys;
    if (!('addressTableLookups' in transaction.message)) {
        return transaction.message.staticAccountKeys;
    }
    const lookupTables = await Promise.all(
        transaction.message.addressTableLookups.map(async ({ accountKey }) => {
            const { value } = await connection.getAddressLookupTable(accountKey, { commitment: 'confirmed' });
            if (!value) throw new Error(`Address lookup table not found: ${accountKey.toBase58()}`);
            return value;
        })
    );
    return transaction.message.getAccountKeys({ addressLookupTableAccounts: lookupTables }).keySegments().flat();
}

function formatInstructionName(value: string): string {
    return value.charAt(0).toUpperCase() + value.slice(1);
}
