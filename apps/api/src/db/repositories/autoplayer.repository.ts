import { and, asc, eq, inArray, notExists, sql } from "drizzle-orm";
import { db } from "../client.js";
import { arenas, cs2Autoplayers, cs2AutoplayerWithdrawals } from "../schema.js";

export const autoplayerRepository = {
  async reserve(arenaId: string, wallets: readonly string[], count: number) {
    return db.transaction(async (tx) => {
      // Serialize reservations in this lobby; skip wallets locked by a concurrent lobby or operator.
      const [lobby] = await tx.select({ id: arenas.id }).from(arenas)
        .where(and(eq(arenas.id, arenaId), eq(arenas.status, "lobby"))).for("update");
      if (lobby === undefined) return [];
      const existing = await tx.select({ walletAddress: cs2Autoplayers.walletAddress }).from(cs2Autoplayers)
        .where(eq(cs2Autoplayers.reservedArenaId, arenaId));
      if (existing.length > 0) return existing.map(({ walletAddress }) => walletAddress);
      if (wallets.length === 0 || count <= 0) return [];
      const assigned = tx.select({ id: arenas.id }).from(arenas)
        .where(and(eq(arenas.id, cs2Autoplayers.reservedArenaId), inArray(arenas.status, ["lobby", "live"])));
      const selected = await tx.select({ walletAddress: cs2Autoplayers.walletAddress }).from(cs2Autoplayers)
        .where(and(eq(cs2Autoplayers.enabled, true), inArray(cs2Autoplayers.walletAddress, wallets), notExists(assigned)))
        .orderBy(sql`random()`).limit(count).for("update", { skipLocked: true });
      const addresses = selected.map(({ walletAddress }) => walletAddress);
      if (addresses.length > 0) await tx.update(cs2Autoplayers).set({ reservedArenaId: arenaId })
        .where(inArray(cs2Autoplayers.walletAddress, addresses));
      return addresses;
    });
  },
  list: () => db.select({ walletAddress: cs2Autoplayers.walletAddress, name: cs2Autoplayers.name, enabled: cs2Autoplayers.enabled })
    .from(cs2Autoplayers).orderBy(asc(cs2Autoplayers.createdAt), asc(cs2Autoplayers.walletAddress)),

  async find(walletAddress: string) {
    const [row] = await db.select().from(cs2Autoplayers).where(eq(cs2Autoplayers.walletAddress, walletAddress));
    return row;
  },

  async create(wallet: { walletAddress: string; sealedSeed: string }) {
    await db.insert(cs2Autoplayers).values(wallet);
  },

  async setName(walletAddress: string, name: string | null) {
    return db.transaction(async (tx) => {
      const [previous] = await tx.select({ name: cs2Autoplayers.name }).from(cs2Autoplayers)
        .where(eq(cs2Autoplayers.walletAddress, walletAddress)).for("update");
      if (previous === undefined) return undefined;
      await tx.update(cs2Autoplayers).set({ name, updatedAt: new Date() })
        .where(eq(cs2Autoplayers.walletAddress, walletAddress));
      return previous;
    });
  },

  async setEnabled(walletAddress: string, enabled: boolean) {
    return db.transaction(async (tx) => {
      const [wallet] = await tx.select({ walletAddress: cs2Autoplayers.walletAddress }).from(cs2Autoplayers)
        .where(eq(cs2Autoplayers.walletAddress, walletAddress)).for("update");
      if (!wallet) return false;
      if (enabled) {
        const [pending] = await tx.select({ id: cs2AutoplayerWithdrawals.id }).from(cs2AutoplayerWithdrawals)
          .where(and(eq(cs2AutoplayerWithdrawals.walletAddress, walletAddress), eq(cs2AutoplayerWithdrawals.status, "pending")));
        if (pending) return false;
      }
      await tx.update(cs2Autoplayers).set({ enabled, updatedAt: new Date() })
        .where(eq(cs2Autoplayers.walletAddress, walletAddress));
      return true;
    });
  },
};
