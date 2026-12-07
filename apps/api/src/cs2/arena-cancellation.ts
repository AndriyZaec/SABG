import type { Arena, Uuid } from "@arena/contracts";
import { tryAcquireArenaCancellationLock } from "../db/client.js";
import { arenaRepository } from "../db/repositories/arena.repository.js";
import { cancelArenaOnchain } from "../onchain/index.js";
import { reconcileCancelledOpponentEntry } from "./opponent-entry.js";

export async function finishArenaCancellation(arenaId: Uuid, abandonedBefore?: Date): Promise<Arena | undefined> {
  const release = await tryAcquireArenaCancellationLock(arenaId);
  if (release === undefined) return undefined;
  try {
    const arena = await arenaRepository.findById(arenaId);
    if (arena?.status === "cancelled") return arena;
    if (arena?.status !== "lobby") return undefined;
    const existing = await arenaRepository.getCancellationIntent(arenaId);
    const intent = existing ?? (abandonedBefore === undefined ? undefined
      : await arenaRepository.requestCancellationForAbandonedEntry(arenaId, abandonedBefore));
    if (intent === undefined) return undefined;

    if (arena.onchainArenaId !== undefined) {
      const cancellationSlot = await cancelArenaOnchain(arena.onchainArenaId);
      await reconcileCancelledOpponentEntry(arenaId, arena.onchainArenaId, cancellationSlot);
    }
    const cancelled = await arenaRepository.cancelIfLobby(arenaId, intent);
    if (cancelled === undefined) throw new Error(`Arena ${arenaId} changed state while cancelling`);
    return cancelled;
  } finally {
    await release();
  }
}
