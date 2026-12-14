// User persistence. `upsertByWallet` backs POST /auth/wallet (gateway/auth.ts): a wallet
// address always maps to the same User row, created on first sign-in.

import { eq } from "drizzle-orm";
import type { User, WalletAddress } from "@arena/contracts";
import { db } from "../client.js";
import { users } from "../schema.js";
import { userRowToEntity } from "../mappers.js";

function isNicknameConflict(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return [error, cause].some((value) => typeof value === "object" && value !== null
    && "code" in value && value.code === "23505"
    && "constraint_name" in value && value.constraint_name === "user_custom_nickname_idx");
}

export const userRepository = {
  async upsertByWallet(walletAddress: WalletAddress, username: string): Promise<User> {
    const [row] = await db
      .insert(users)
      .values({ walletAddress, username })
      .onConflictDoUpdate({
        target: users.walletAddress,
        // Keep the existing username on repeat sign-in — only wallet identity is upserted.
        set: { walletAddress },
      })
      .returning();
    if (!row) throw new Error(`upsertByWallet(${walletAddress}) returned no row`);
    return userRowToEntity(row);
  },

  async updateUsername(id: string, username: string): Promise<
    { kind: "updated"; user: User } | { kind: "not_found" } | { kind: "taken" }
  > {
    try {
      const [row] = await db.update(users).set({ username, updatedAt: new Date() }).where(eq(users.id, id)).returning();
      return row ? { kind: "updated", user: userRowToEntity(row) } : { kind: "not_found" };
    } catch (error) {
      if (isNicknameConflict(error)) return { kind: "taken" };
      throw error;
    }
  },

  async findById(id: string): Promise<User | undefined> {
    const [row] = await db.select().from(users).where(eq(users.id, id));
    return row ? userRowToEntity(row) : undefined;
  },
};
