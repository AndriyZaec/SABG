import { randomUUID } from "node:crypto";
import bs58 from "bs58";
import { Connection, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AdminAutoplayerWithdrawal, AdminMutationCommand } from "@arena/contracts";
import { db } from "../db/client.js";
import { arenas, cs2Autoplayers, cs2AutoplayerWithdrawals as withdrawals, entryPasses, payoutPlans, payouts } from "../db/schema.js";
import { onchainConfig } from "../onchain/config.js";
import { openAutoplayerWallet, readAutoplayerWrappingKey } from "./autoplayer-vault.js";

type Wallet = typeof cs2Autoplayers.$inferSelect;
type Attempt = typeof withdrawals.$inferSelect;
type Executor = Pick<typeof db, "select">;
type Command = Extract<AdminMutationCommand, { type: "autoplayers.withdraw" | "autoplayers.withdraw.retry" }>;

async function devnetConnection(): Promise<Connection | undefined> {
  if (!onchainConfig.enabled) return undefined;
  const connection = new Connection(onchainConfig.rpcUrl, "finalized");
  return await connection.getGenesisHash() === "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" ? connection : undefined;
}

async function unavailable(executor: Executor, wallet: Wallet): Promise<string | undefined> {
  if (wallet.enabled) return "Disable this Autoplayer before withdrawing.";
  if (wallet.reservedArenaId !== null) {
    const [arena] = await executor.select({ status: arenas.status }).from(arenas).where(eq(arenas.id, wallet.reservedArenaId));
    if (arena?.status === "lobby" || arena?.status === "live") return "This wallet is reserved for an active arena.";
  }
  const [obligation] = await executor.select({ id: entryPasses.id }).from(entryPasses)
    .innerJoin(arenas, eq(arenas.id, entryPasses.arenaId))
    .leftJoin(payoutPlans, eq(payoutPlans.arenaId, arenas.id))
    .leftJoin(payouts, and(eq(payouts.arenaId, arenas.id), eq(payouts.userId, entryPasses.userId), eq(payouts.status, "sent")))
    .where(and(eq(entryPasses.walletAddress, wallet.walletAddress), eq(entryPasses.status, "paid"), sql`(
      ${arenas.status} in ('lobby', 'live', 'cancelled') or
      (${payoutPlans.winnerIds} ? ${entryPasses.userId}::text and ${payouts.id} is null)
    )`)).limit(1);
  return obligation ? "Wait for this wallet’s arenas, payouts and refunds to finish." : undefined;
}

async function buildQuote(connection: Connection, address: string) {
  const from = new PublicKey(address);
  const to = new PublicKey(onchainConfig.treasuryAddress);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("finalized");
  const transaction = new Transaction({ feePayer: from, blockhash, lastValidBlockHeight });
  transaction.add(SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports: 0 }));
  const [{ value: feeLamports }, balance] = await Promise.all([
    connection.getFeeForMessage(transaction.compileMessage(), "finalized"), connection.getBalance(from, "finalized"),
  ]);
  if (from.equals(to) || feeLamports === null || !Number.isSafeInteger(balance) || balance <= feeLamports) return undefined;
  const lamports = balance - feeLamports;
  transaction.instructions[0] = SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports });
  return { transaction, lastValidBlockHeight, lamports, feeLamports, treasuryAddress: to.toBase58() };
}

function publicAttempt(row: Attempt): AdminAutoplayerWithdrawal {
  const { id: quoteId, status, lamports, feeLamports, treasuryAddress, signature } = row;
  return { status, quoteId, lamports, feeLamports, treasuryAddress, signature };
}

async function refresh(connection: Connection, row: Attempt): Promise<Attempt> {
  if (row.status !== "pending") return row;
  const height = await connection.getBlockHeight("finalized");
  const { value: [observed] } = await connection.getSignatureStatuses([row.signature], { searchTransactionHistory: true });
  let status = row.status as Attempt["status"];
  if (observed?.confirmationStatus === "finalized") status = observed.err === null ? "finalized" : "failed";
  else if (observed == null && height > row.lastValidBlockHeight) status = "expired";
  if (status === "pending") return row;
  await db.update(withdrawals).set({ status, updatedAt: new Date() })
    .where(and(eq(withdrawals.id, row.id), eq(withdrawals.status, "pending")));
  return { ...row, status };
}

export async function autoplayersWithdrawalQuote(walletAddress: string, fresh: boolean): Promise<AdminAutoplayerWithdrawal> {
  const [wallet] = await db.select().from(cs2Autoplayers).where(eq(cs2Autoplayers.walletAddress, walletAddress));
  if (wallet === undefined) return { status: "blocked", reason: "Autoplayer not found." };
  const [latest] = await db.select().from(withdrawals).where(eq(withdrawals.walletAddress, walletAddress))
    .orderBy(desc(withdrawals.createdAt)).limit(1);
  const connection = await devnetConnection();
  if (connection === undefined) return { status: "blocked", reason: "Withdrawals require Solana devnet." };
  if (latest !== undefined && (!fresh || latest.status === "pending")) return publicAttempt(await refresh(connection, latest));
  const reason = await unavailable(db, wallet);
  if (reason !== undefined) return { status: "blocked", reason };
  const quote = await buildQuote(connection, walletAddress);
  if (quote === undefined) return { status: "blocked", reason: "No balance available after fees." };
  return { status: "ready", quoteId: randomUUID(), treasuryAddress: quote.treasuryAddress, lamports: quote.lamports, feeLamports: quote.feeLamports };
}

export async function withdrawAutoplayer(command: Command): Promise<AdminAutoplayerWithdrawal> {
  const connection = await devnetConnection();
  if (connection === undefined) return { status: "blocked", reason: "Withdrawals require Solana devnet." };
  const prepared = await db.transaction(async (tx) => {
    const [wallet] = await tx.select().from(cs2Autoplayers).where(eq(cs2Autoplayers.walletAddress, command.walletAddress)).for("update");
    if (wallet === undefined) return { reason: "Autoplayer not found." } as const;
    const [existing] = await tx.select().from(withdrawals).where(and(eq(withdrawals.id, command.quoteId), eq(withdrawals.walletAddress, command.walletAddress)));
    if (existing !== undefined) return { row: existing } as const;
    if (command.type === "autoplayers.withdraw.retry") return { reason: "Withdrawal not found." } as const;
    const [pending] = await tx.select({ id: withdrawals.id }).from(withdrawals)
      .where(and(eq(withdrawals.walletAddress, command.walletAddress), eq(withdrawals.status, "pending")));
    if (pending !== undefined) return { reason: "A withdrawal is already pending." } as const;
    const reason = await unavailable(tx, wallet);
    if (reason !== undefined) return { reason } as const;
    const quote = await buildQuote(connection, command.walletAddress);
    if (quote === undefined || quote.lamports !== command.lamports || quote.feeLamports !== command.feeLamports ||
        quote.treasuryAddress !== command.treasuryAddress) return { reason: "Balance or fee changed. Refresh the quote." } as const;
    const key = readAutoplayerWrappingKey();
    if (key === undefined) return { reason: "Autoplayer key storage is not configured." } as const;
    try {
      quote.transaction.sign(openAutoplayerWallet(wallet.walletAddress, wallet.sealedSeed, key));
    } finally {
      key.fill(0);
    }
    const signature = quote.transaction.signature;
    if (signature === null) throw new Error("Could not sign Autoplayer withdrawal");
    const [row] = await tx.insert(withdrawals).values({
      id: command.quoteId, walletAddress: wallet.walletAddress, treasuryAddress: quote.treasuryAddress,
      lamports: quote.lamports, feeLamports: quote.feeLamports, signature: bs58.encode(signature),
      signedTransaction: quote.transaction.serialize().toString("base64"), lastValidBlockHeight: quote.lastValidBlockHeight,
      status: "pending",
    }).returning();
    if (row === undefined) throw new Error("Could not persist Autoplayer withdrawal");
    return { row } as const;
  });

  if (prepared.row === undefined) return { status: "blocked", reason: prepared.reason };
  const row = await refresh(connection, prepared.row);
  if (row.status === "pending") {
    try {
      await connection.sendRawTransaction(Buffer.from(row.signedTransaction, "base64"), { maxRetries: 0 });
    } catch {
      // A submission timeout can happen after broadcast. The recorded signature remains authoritative.
    }
  }
  return publicAttempt(row);
}
