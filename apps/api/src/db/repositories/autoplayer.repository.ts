import { asc, eq } from "drizzle-orm";
import { db } from "../client.js";
import { cs2Autoplayers } from "../schema.js";

export const autoplayerRepository = {
  list: () => db.select({ walletAddress: cs2Autoplayers.walletAddress, enabled: cs2Autoplayers.enabled })
    .from(cs2Autoplayers).orderBy(asc(cs2Autoplayers.createdAt), asc(cs2Autoplayers.walletAddress)),

  async find(walletAddress: string) {
    const [row] = await db.select().from(cs2Autoplayers).where(eq(cs2Autoplayers.walletAddress, walletAddress));
    return row;
  },

  async create(wallet: { walletAddress: string; sealedSeed: string }) {
    await db.insert(cs2Autoplayers).values(wallet);
  },

  async setEnabled(walletAddress: string, enabled: boolean) {
    await db.update(cs2Autoplayers).set({ enabled, updatedAt: new Date() })
      .where(eq(cs2Autoplayers.walletAddress, walletAddress));
  },
};
