import { and, eq, sql } from "drizzle-orm";
import bs58 from "bs58";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import type { Arena, Uuid } from "@arena/contracts";
import { db } from "../db/client.js";
import { arenas, arenaPlayers, cs2OpponentEntries, entryPasses } from "../db/schema.js";
import { userRepository } from "../db/repositories/user.repository.js";
import { buildBuyEntryTx, buildProgram, deriveArenaPdas, deriveEntryPass, loadKeypair } from "../onchain/arena-program.js";
import { onchainConfig } from "../onchain/config.js";
import { logger } from "../grid/logger.js";
import { sleep } from "../shared/sleep.js";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAX_ENTRY_LAMPORTS = 100_000_000;

export interface Cs2OpponentEntry {
  walletAddress: string;
  buy(arena: Arena): Promise<{ userId: Uuid; username: string; joinedAt: string } | undefined>;
}

type Attempt = typeof cs2OpponentEntries.$inferSelect;

async function readAttempt(arenaId: Uuid): Promise<Attempt | undefined> {
  const [attempt] = await db.select().from(cs2OpponentEntries).where(eq(cs2OpponentEntries.arenaId, arenaId));
  return attempt;
}

export async function findCs2OpponentEntry(arenaId: Uuid): Promise<{ userId: Uuid; walletAddress: string } | undefined> {
  return readAttempt(arenaId);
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
      .where(eq(cs2OpponentEntries.arenaId, attempt.arenaId));
    if (meta.err !== null) return;
    const [inserted] = await tx.insert(entryPasses).values({
      arenaId: attempt.arenaId,
      userId: attempt.userId,
      walletAddress: attempt.walletAddress,
      txSignature: attempt.signature,
      amountLamports: attempt.entryFeeLamports,
      purchasedAt: new Date(),
      status: "paid",
    }).onConflictDoNothing({ target: [entryPasses.arenaId, entryPasses.userId] }).returning();
    if (inserted === undefined) return;
    await tx.insert(arenaPlayers).values({ arenaId: attempt.arenaId, userId: attempt.userId, status: "active", score: 0, joinedAt: new Date() })
      .onConflictDoNothing({ target: [arenaPlayers.arenaId, arenaPlayers.userId] });
    const [updated] = await tx.update(arenas).set({
      activePlayersCount: sql`${arenas.activePlayersCount} + 1`,
      prizePoolLamports: sql`${arenas.prizePoolLamports} + ${attempt.entryFeeLamports}`,
    }).where(and(eq(arenas.id, attempt.arenaId), eq(arenas.status, "lobby"))).returning({ id: arenas.id });
    if (updated === undefined) throw new Error(`CS2 opponent entered an arena outside its lobby: ${attempt.arenaId}`);
  });
  return meta.err === null;
}

/** Called after on-chain cancellation, before the lobby becomes refundable in Postgres. */
export async function reconcileCancelledOpponentEntry(arenaId: Uuid, onchainArenaId: number): Promise<void> {
  const attempt = await readAttempt(arenaId);
  if (attempt === undefined || attempt.txFeeLamports !== null) return;
  const connection = new Connection(onchainConfig.rpcUrl, "finalized");
  if (await reconcile(connection, attempt)) return;
  const { program } = buildProgram();
  const { arena } = deriveArenaPdas(program.programId, new BN(onchainArenaId));
  const pass = deriveEntryPass(program.programId, arena, new PublicKey(attempt.walletAddress));
  if (await connection.getAccountInfo(pass, "finalized") !== null) {
    throw new Error(`Finalized CS2 opponent entry is not yet readable: ${attempt.signature}`);
  }
}

export async function createDevnetOpponentEntry(secret: string): Promise<Cs2OpponentEntry> {
  if (!onchainConfig.enabled) throw new Error("CS2 opponent entries require on-chain arenas");
  const connection = new Connection(onchainConfig.rpcUrl, "finalized");
  if (await connection.getGenesisHash() !== DEVNET_GENESIS) throw new Error("CS2 opponent entries require Solana devnet");
  let signer;
  try {
    signer = loadKeypair(secret);
  } catch {
    throw new Error("Invalid CS2 opponent keypair");
  }
  if (onchainConfig.authoritySecret !== undefined && signer.publicKey.equals(loadKeypair(onchainConfig.authoritySecret).publicKey)) {
    throw new Error("The CS2 opponent requires a separate wallet from the arena authority");
  }
  const walletAddress = signer.publicKey.toBase58();

  return {
    walletAddress,
    async buy(arena) {
      if (arena.status !== "lobby" || arena.onchainArenaId === undefined || arena.entryFeeLamports <= 0 ||
          arena.entryFeeLamports > MAX_ENTRY_LAMPORTS) return undefined;
      const user = await userRepository.upsertByWallet(walletAddress, `fan_${walletAddress.slice(0, 6)}`);
      let attempt = await readAttempt(arena.id);
      if (attempt !== undefined && attempt.userId !== user.id) return undefined;
      if (attempt === undefined) {
        const raw = await buildBuyEntryTx(arena.onchainArenaId, walletAddress);
        const transaction = Transaction.from(Buffer.from(raw, "base64"));
        transaction.sign(signer);
        if (transaction.signature === null) throw new Error("CS2 opponent entry could not be signed");
        const [created] = await db.insert(cs2OpponentEntries).values({
          arenaId: arena.id, userId: user.id, walletAddress,
          signature: bs58.encode(transaction.signature), entryFeeLamports: arena.entryFeeLamports,
        }).onConflictDoNothing({ target: cs2OpponentEntries.arenaId }).returning();
        attempt = created ?? await readAttempt(arena.id);
        if (attempt === undefined || attempt.userId !== user.id) return undefined;
        if (created !== undefined) {
          try {
            await connection.sendRawTransaction(transaction.serialize(), { maxRetries: 0 });
          } catch (err) {
            // Transport errors can occur after broadcast; the saved signature is the source of truth.
            logger.warn({ err, arenaId: arena.id, signature: attempt.signature }, "cs2: opponent entry send was not acknowledged");
          }
        }
      }

      const deadline = Date.now() + 20_000;
      do {
        const { value } = await connection.getSignatureStatuses([attempt.signature], { searchTransactionHistory: true });
        if (value[0]?.confirmationStatus === "finalized") {
          if (await reconcile(connection, attempt)) {
            return { userId: user.id, username: user.username, joinedAt: new Date().toISOString() };
          }
          if (value[0].err !== null) return undefined;
        }
        if (Date.now() >= deadline) return undefined;
        await sleep(1_000);
      } while (true);
    },
  };
}
