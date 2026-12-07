import { and, eq, sql } from "drizzle-orm";
import bs58 from "bs58";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";
import type { Arena, Uuid } from "@arena/contracts";
import { db } from "../db/client.js";
import type { DatabaseTransaction } from "../db/client.js";
import { arenas, arenaPlayers, cs2OpponentEntries, entryPasses } from "../db/schema.js";
import { autoplayerRepository } from "../db/repositories/autoplayer.repository.js";
import { userRepository } from "../db/repositories/user.repository.js";
import { buildBuyEntryTx, buildProgram, deriveArenaPdas, deriveEntryPass } from "../onchain/arena-program.js";
import { onchainConfig } from "../onchain/config.js";
import { logger } from "../grid/logger.js";
import { sleep } from "../shared/sleep.js";
import { openAutoplayerWallet, readAutoplayerWrappingKey } from "./autoplayer-vault.js";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAX_ENTRY_LAMPORTS = 100_000_000;

export interface Cs2OpponentEntry {
  fill(arena: Arena, count: number, humanWallets: readonly string[], canFund: () => boolean): Promise<void>;
}

type Attempt = typeof cs2OpponentEntries.$inferSelect;

export async function listCs2OpponentEntries(arenaId: Uuid): Promise<Attempt[]> {
  return db.select().from(cs2OpponentEntries).where(eq(cs2OpponentEntries.arenaId, arenaId));
}

async function reconcile(connection: Connection, attempt: Attempt): Promise<boolean> {
  const transaction = await connection.getTransaction(attempt.signature, { commitment: "finalized" });
  if (transaction === null) return false;
  const meta = transaction.meta;
  const before = meta?.preBalances[0];
  const after = meta?.postBalances[0];
  if (!meta || before === undefined || after === undefined || transaction.transaction.message.accountKeys[0]?.toBase58() !== attempt.walletAddress) {
    throw new Error(`Cannot verify CS2 opponent entry ${attempt.signature}`);
  }
  const rent = meta.err === null ? before - after - attempt.entryFeeLamports - meta.fee : 0;
  if (!Number.isSafeInteger(rent) || rent < 0) throw new Error(`Invalid costs for CS2 opponent entry ${attempt.signature}`);

  await db.transaction(async (tx) => {
    await tx.update(cs2OpponentEntries).set({ txFeeLamports: meta.fee, entryRentLamports: rent })
      .where(eq(cs2OpponentEntries.signature, attempt.signature));
    if (meta.err === null) await recordEntryPass(tx, attempt, "paid");
  });
  return meta.err === null;
}

async function recordEntryPass(
  tx: DatabaseTransaction,
  attempt: Attempt,
  status: "paid" | "refunded",
): Promise<void> {
  const [inserted] = await tx.insert(entryPasses).values({
    arenaId: attempt.arenaId,
    userId: attempt.userId,
    walletAddress: attempt.walletAddress,
    txSignature: attempt.signature,
    amountLamports: attempt.entryFeeLamports,
    purchasedAt: new Date(),
    status,
  }).onConflictDoNothing({ target: [entryPasses.arenaId, entryPasses.userId] }).returning();
  if (inserted === undefined || status === "refunded") return;
  await tx.insert(arenaPlayers).values({ arenaId: attempt.arenaId, userId: attempt.userId, status: "active", score: 0, joinedAt: new Date() })
    .onConflictDoNothing({ target: [arenaPlayers.arenaId, arenaPlayers.userId] });
  const [updated] = await tx.update(arenas).set({
    activePlayersCount: sql`${arenas.activePlayersCount} + 1`,
    prizePoolLamports: sql`${arenas.prizePoolLamports} + ${attempt.entryFeeLamports}`,
  }).where(and(eq(arenas.id, attempt.arenaId), eq(arenas.status, "lobby"))).returning({ id: arenas.id });
  if (updated === undefined) throw new Error(`CS2 opponent entered an arena outside its lobby: ${attempt.arenaId}`);
}

/** Called after on-chain cancellation, before the lobby becomes refundable in Postgres. */
export async function reconcileCancelledOpponentEntry(arenaId: Uuid, onchainArenaId: number, cancellationSlot: number): Promise<void> {
  const attempts = (await listCs2OpponentEntries(arenaId)).filter((attempt) => attempt.txFeeLamports === null);
  if (attempts.length === 0) return;
  const connection = new Connection(onchainConfig.rpcUrl, "finalized");
  const { program } = buildProgram();
  const { arena } = deriveArenaPdas(program.programId, new anchor.BN(onchainArenaId));
  for (const attempt of attempts) {
    const player = new PublicKey(attempt.walletAddress);
    const pass = deriveEntryPass(program.programId, arena, player);
    const account = await connection.getAccountInfo(pass, { commitment: "finalized", minContextSlot: cancellationSlot });
    if (account === null) continue;
    if (!account.owner.equals(program.programId)) throw new Error(`Unexpected EntryPass owner: ${pass.toBase58()}`);
    const entry = program.coder.accounts.decode("entryPass", account.data) as {
      arena: PublicKey; player: PublicKey; amountLamports: anchor.BN; refunded: boolean;
    };
    if (!entry.arena.equals(arena) || !entry.player.equals(player) || !entry.amountLamports.eq(new anchor.BN(attempt.entryFeeLamports))) {
      throw new Error(`EntryPass does not match CS2 opponent entry ${attempt.signature}`);
    }
    // A finalized program-owned pass proves the payment; fee and rent may be unavailable.
    await db.transaction((tx) => recordEntryPass(tx, attempt, entry.refunded ? "refunded" : "paid"));
  }
}

export function createDevnetOpponentEntry(): Cs2OpponentEntry {
  if (!onchainConfig.enabled) throw new Error("CS2 opponent entries require on-chain arenas");
  const connection = new Connection(onchainConfig.rpcUrl, "finalized");
  let devnetVerified = false;
  async function verifyDevnet(): Promise<void> {
    if (devnetVerified) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const genesis = await Promise.race([
        connection.getGenesisHash(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Solana devnet verification timed out")), 3_000);
        }),
      ]);
      if (genesis !== DEVNET_GENESIS) throw new Error("CS2 opponent entries require Solana devnet");
      devnetVerified = true;
    } finally {
      clearTimeout(timeout);
    }
  }
  return {
    async fill(arena, count, humanWallets, canFund) {
      const { onchainArenaId } = arena;
      if (arena.status !== "lobby" || onchainArenaId === undefined || humanWallets.length === 0 ||
          arena.entryFeeLamports <= 0 || arena.entryFeeLamports > MAX_ENTRY_LAMPORTS) return;
      await verifyDevnet();
      const previous = await listCs2OpponentEntries(arena.id);
      const key = readAutoplayerWrappingKey();
      try {
        if (count > 0 && key !== undefined && previous.length === 0 && canFund()) {
          const wallets = (await autoplayerRepository.list()).filter((wallet) => wallet.enabled && !humanWallets.includes(wallet.walletAddress));
          const funded: string[] = [];
          if (wallets.length > 0) {
            const { program } = buildProgram();
            const rent = await connection.getMinimumBalanceForRentExemption(program.account.entryPass.size);
            // The standard entry transaction has one signature; leave a small fee margin.
            const required = arena.entryFeeLamports + rent + 10_000;
            for (let i = 0; i < wallets.length; i += 100) {
              const batch = wallets.slice(i, i + 100);
              const accounts = await connection.getMultipleAccountsInfo(batch.map((wallet) => new PublicKey(wallet.walletAddress)), "confirmed");
              batch.forEach((wallet, index) => {
                if ((accounts[index]?.lamports ?? 0) >= required) funded.push(wallet.walletAddress);
              });
            }
          }
          const reserved = await autoplayerRepository.reserve(arena.id, funded, count);
          await Promise.all(reserved.filter((address) => funded.includes(address)).slice(0, count).map(async (address) => {
            try {
              const wallet = await autoplayerRepository.find(address);
              if (wallet?.reservedArenaId !== arena.id || !wallet.enabled) return;
              const signer = openAutoplayerWallet(wallet.walletAddress, wallet.sealedSeed, key);
              const user = await userRepository.upsertByWallet(address, `fan_${address.slice(0, 6)}`);
              const raw = await buildBuyEntryTx(onchainArenaId, address);
              const transaction = Transaction.from(Buffer.from(raw, "base64"));
              transaction.sign(signer);
              if (transaction.signature === null) throw new Error("CS2 opponent entry could not be signed");
              const [saved] = await db.insert(cs2OpponentEntries).values({
                arenaId: arena.id, userId: user.id, walletAddress: address,
                signature: bs58.encode(transaction.signature), entryFeeLamports: arena.entryFeeLamports,
              }).onConflictDoNothing().returning({ signature: cs2OpponentEntries.signature });
              if (saved !== undefined && !canFund()) {
                // We can discard the intent only when we know it was never submitted.
                await db.delete(cs2OpponentEntries).where(eq(cs2OpponentEntries.signature, saved.signature));
              } else if (saved !== undefined) {
                // Match buildBuyEntryTx's blockhash commitment; seating still waits for finality below.
                await connection.sendRawTransaction(transaction.serialize(), { maxRetries: 0, preflightCommitment: "confirmed" });
              }
            } catch (err) {
              logger.warn({ err, arenaId: arena.id, walletAddress: address }, "cs2: Autoplayer entry not acknowledged");
            }
          }));
        }
      } finally {
        key?.fill(0);
      }

      let pending = (await listCs2OpponentEntries(arena.id)).filter(({ txFeeLamports }) => txFeeLamports === null);
      const deadline = Date.now() + 20_000;
      while (pending.length > 0) {
        const { value } = await connection.getSignatureStatuses(pending.map(({ signature }) => signature), { searchTransactionHistory: true });
        for (let index = 0; index < pending.length; index++) {
          if (value[index]?.confirmationStatus === "finalized") await reconcile(connection, pending[index]!);
        }
        pending = (await listCs2OpponentEntries(arena.id)).filter(({ txFeeLamports }) => txFeeLamports === null);
        if (pending.length === 0 || Date.now() >= deadline) break;
        await sleep(1_000);
      }
    },
  };
}
