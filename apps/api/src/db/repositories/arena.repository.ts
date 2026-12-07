import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Arena, ArenaCancelledReason, ArenaMode, Uuid, WalletAddress } from "@arena/contracts";
import { db } from "../client.js";
import { arenas, cs2OpponentEntries, entryPasses } from "../schema.js";
import { arenaRowToEntity } from "../mappers.js";
import { maybeProvisionArena } from "../../onchain/index.js";

const PLACEHOLDER_ESCROW: WalletAddress = "ArEnAEscrowPDA11111111111111111111111111";
const abandonedOpponentPayment = (before: Date) => sql`(
  select max(${cs2OpponentEntries.createdAt}) from ${cs2OpponentEntries}
  where ${cs2OpponentEntries.arenaId} = ${arenas.id}
) < ${before.toISOString()}::timestamptz`;

export const arenaRepository = {
  async findById(id: Uuid): Promise<Arena | undefined> {
    const [row] = await db.select().from(arenas).where(eq(arenas.id, id));
    return row ? arenaRowToEntity(row) : undefined;
  },

  async findByMatchId(matchId: Uuid): Promise<Arena | undefined> {
    const [row] = await db.select().from(arenas).where(eq(arenas.matchId, matchId));
    return row ? arenaRowToEntity(row) : undefined;
  },

  async listByMatchId(matchId: Uuid): Promise<Arena[]> {
    const rows = await db.select().from(arenas).where(eq(arenas.matchId, matchId));
    return rows.map(arenaRowToEntity);
  },

  async upsertForMatch(
    matchId: Uuid,
    defaults: { mode: ArenaMode; entryFeeLamports: number; prizePoolLamports: number },
  ): Promise<Arena> {
    const existing = await this.findByMatchId(matchId);
    if (existing) return existing;

    const [row] = await db
      .insert(arenas)
      .values({
        matchId,
        status: "lobby",
        mode: defaults.mode,
        activePlayersCount: 0,
        entryFeeLamports: defaults.entryFeeLamports,
        prizePoolLamports: defaults.prizePoolLamports,
        escrowAccount: PLACEHOLDER_ESCROW,
        onchainArenaId: null,
      })
      .returning();
    if (!row) throw new Error(`upsertForMatch(${matchId}) returned no row`);
    return arenaRowToEntity(row);
  },

  async ensureOnchain(id: Uuid): Promise<Arena> {
    return db.transaction(async (tx) => {
      // Serialize the shared authority's balance check and spend.
      await tx.execute(sql`select pg_advisory_xact_lock(1397315407, 1)`);
      const [row] = await tx.select().from(arenas).where(eq(arenas.id, id)).for("update");
      if (!row) throw new Error(`Arena ${id} not found during on-chain provisioning`);
      if (row.onchainArenaId != null) return arenaRowToEntity(row);
      if (row.status !== "lobby" || row.cancellationIntent !== null) throw new Error(`Arena ${id} is no longer in lobby`);

      const onchain = await maybeProvisionArena(row.entryFeeLamports, row.id);
      if (!onchain) return arenaRowToEntity(row);
      const [updated] = await tx
        .update(arenas)
        .set({ escrowAccount: onchain.escrowAccount, onchainArenaId: onchain.onchainArenaId })
        .where(eq(arenas.id, id))
        .returning();
      if (!updated) throw new Error(`Arena ${id} disappeared during on-chain provisioning`);
      return arenaRowToEntity(updated);
    });
  },

  async setStatus(id: Uuid, status: Arena["status"]): Promise<void> {
    await db.update(arenas).set({ status }).where(eq(arenas.id, id));
  },

  /** Final Circle starts once per arena; a replayed write keeps the first value. */
  async setFinalCircleFromRound(id: Uuid, round: number): Promise<void> {
    await db
      .update(arenas)
      .set({ finalCircleFromRound: round })
      .where(and(eq(arenas.id, id), isNull(arenas.finalCircleFromRound)));
  },

  async clearCancelledBalances(id: Uuid): Promise<void> {
    await db
      .update(arenas)
      .set({ activePlayersCount: 0, prizePoolLamports: 0 })
      .where(and(eq(arenas.id, id), eq(arenas.status, "cancelled")));
  },

  // A cancelled or finished arena must never go live again; live stays allowed so a retry is idempotent.
  async setLiveIfOpen(id: Uuid): Promise<Arena | undefined> {
    const [row] = await db
      .update(arenas)
      .set({ status: "live" })
      .where(and(eq(arenas.id, id), inArray(arenas.status, ["lobby", "live"]), isNull(arenas.cancellationIntent)))
      .returning();
    return row ? arenaRowToEntity(row) : undefined;
  },

  async setFinishedIfLive(id: Uuid): Promise<Arena | undefined> {
    const [row] = await db
      .update(arenas)
      .set({ status: "finished" })
      .where(and(eq(arenas.id, id), eq(arenas.status, "live")))
      .returning();
    return row ? arenaRowToEntity(row) : undefined;
  },

  async getCancellationIntent(id: Uuid): Promise<ArenaCancelledReason | undefined> {
    const [row] = await db.select({ reason: arenas.cancellationIntent }).from(arenas).where(eq(arenas.id, id));
    return row?.reason ?? undefined;
  },

  async requestCancellation(id: Uuid, reason: ArenaCancelledReason): Promise<ArenaCancelledReason | undefined> {
    const [row] = await db.update(arenas)
      .set({ cancellationIntent: sql`coalesce(${arenas.cancellationIntent}, ${reason})` })
      .where(and(eq(arenas.id, id), eq(arenas.status, "lobby")))
      .returning({ reason: arenas.cancellationIntent });
    return row?.reason ?? undefined;
  },

  async listPendingCancellationIds(limit: number, abandonedBefore: Date): Promise<Uuid[]> {
    const rows = await db.select({ id: arenas.id }).from(arenas)
      .where(and(eq(arenas.status, "lobby"), or(isNotNull(arenas.cancellationIntent), abandonedOpponentPayment(abandonedBefore))))
      .orderBy(asc(arenas.updatedAt), asc(arenas.id)).limit(limit);
    return rows.map(({ id }) => id);
  },

  async requestCancellationForAbandonedEntry(id: Uuid, before: Date): Promise<ArenaCancelledReason | undefined> {
    const [row] = await db.update(arenas).set({ cancellationIntent: "insufficient_players" })
      .where(and(eq(arenas.id, id), eq(arenas.status, "lobby"), isNull(arenas.cancellationIntent), abandonedOpponentPayment(before)))
      .returning({ reason: arenas.cancellationIntent });
    return row?.reason ?? undefined;
  },

  async touchCancellationIntent(id: Uuid): Promise<void> {
    await db.update(arenas).set({ updatedAt: new Date() })
      .where(and(eq(arenas.id, id), eq(arenas.status, "lobby")));
  },

  async cancelIfLobby(id: Uuid, reason: ArenaCancelledReason): Promise<Arena | undefined> {
    const [row] = await db
      .update(arenas)
      .set({ status: "cancelled", cancelledReason: reason, cancellationIntent: null })
      .where(and(eq(arenas.id, id), eq(arenas.status, "lobby")))
      .returning();
    return row ? arenaRowToEntity(row) : undefined;
  },

  /** Operator stop of a live arena: only while nobody's entry is paid, checked in the same statement. */
  async cancelLiveIfEmpty(id: Uuid, reason: ArenaCancelledReason): Promise<Arena | undefined> {
    const [row] = await db
      .update(arenas)
      .set({ status: "cancelled", cancelledReason: reason })
      .where(and(
        eq(arenas.id, id),
        eq(arenas.status, "live"),
        sql`not exists (select 1 from ${entryPasses} where ${entryPasses.arenaId} = ${id} and ${entryPasses.status} = 'paid')`,
      ))
      .returning();
    return row ? arenaRowToEntity(row) : undefined;
  },

  // Keep increments atomic under concurrent joins.
  async bumpActivePlayers(id: Uuid, delta: number): Promise<void> {
    await db
      .update(arenas)
      .set({ activePlayersCount: sql`${arenas.activePlayersCount} + ${delta}` })
      .where(eq(arenas.id, id));
  },

  // Keep the persisted pool reconciled with escrow under concurrent entries.
  async bumpPrizePool(id: Uuid, delta: number): Promise<void> {
    await db
      .update(arenas)
      .set({ prizePoolLamports: sql`${arenas.prizePoolLamports} + ${delta}` })
      .where(eq(arenas.id, id));
  },
};
