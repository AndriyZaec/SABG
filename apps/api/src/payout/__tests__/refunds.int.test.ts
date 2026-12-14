import { randomUUID } from "node:crypto";
import dotenv from "dotenv";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Arena } from "@arena/contracts";
import { Connection, Keypair } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";

dotenv.config();

const RUN = Boolean(process.env["DATABASE_URL"]);

const onchainMocks = vi.hoisted(() => ({ cancelArenaOnchain: vi.fn(), refundArenaEntryOnchain: vi.fn() }));
vi.mock("../../onchain/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../onchain/index.js")>()),
  cancelArenaOnchain: onchainMocks.cancelArenaOnchain,
  refundArenaEntryOnchain: onchainMocks.refundArenaEntryOnchain,
}));

describe.skipIf(!RUN)("processPendingRefunds (integration, requires DATABASE_URL)", () => {
  let db: typeof import("../../db/client.js")["db"];
  let schema: typeof import("../../db/schema.js");
  let arenaRepository: typeof import("../../db/repositories/arena.repository.js")["arenaRepository"];
  let matchRepository: typeof import("../../db/repositories/match.repository.js")["matchRepository"];
  let entryPassRepository: typeof import("../../db/repositories/entry-pass.repository.js")["entryPassRepository"];
  let userRepository: typeof import("../../db/repositories/user.repository.js")["userRepository"];
  let processPendingRefunds: typeof import("../refunds.js")["processPendingRefunds"];

  const arenaIds: string[] = [];
  const matchIds: string[] = [];
  const userIds: string[] = [];

  beforeAll(async () => {
    ({ db } = await import("../../db/client.js"));
    schema = await import("../../db/schema.js");
    ({ arenaRepository } = await import("../../db/repositories/arena.repository.js"));
    ({ matchRepository } = await import("../../db/repositories/match.repository.js"));
    ({ entryPassRepository } = await import("../../db/repositories/entry-pass.repository.js"));
    ({ userRepository } = await import("../../db/repositories/user.repository.js"));
    ({ processPendingRefunds } = await import("../refunds.js"));
  });

  beforeEach(() => {
    onchainMocks.cancelArenaOnchain.mockReset().mockResolvedValue(42);
    onchainMocks.refundArenaEntryOnchain.mockReset();
    onchainMocks.refundArenaEntryOnchain.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    if (db === undefined) return;
    for (const arenaId of arenaIds) {
      await db.delete(schema.entryPasses).where(eq(schema.entryPasses.arenaId, arenaId));
      await db.delete(schema.arenas).where(eq(schema.arenas.id, arenaId));
    }
    for (const matchId of matchIds) await db.delete(schema.matches).where(eq(schema.matches.id, matchId));
    for (const userId of userIds) await db.delete(schema.users).where(eq(schema.users.id, userId));
  });

  async function seedArena(status: Arena["status"], onchainArenaId: number | null, walletCount: number) {
    const match = await matchRepository.upsertByTxoddsFixtureId(Math.floor(Math.random() * 1_000_000_000), {
      homeTeam: `Home ${randomUUID()}`,
      awayTeam: `Away ${randomUUID()}`,
      startTime: new Date(),
    });
    matchIds.push(match.id);
    const arena = await arenaRepository.upsertForMatch(match.id, { mode: "hardcore", entryFeeLamports: 1000, prizePoolLamports: 0 });
    arenaIds.push(arena.id);
    await db
      .update(schema.arenas)
      .set({ status, onchainArenaId, activePlayersCount: walletCount, prizePoolLamports: walletCount * 1000 })
      .where(eq(schema.arenas.id, arena.id));

    const passes = [];
    for (let i = 0; i < walletCount; i++) {
      const suffix = randomUUID();
      const wallet = `int-test-wallet-${suffix}`;
      const user = await userRepository.upsertByWallet(wallet, `refund-player-${suffix}`);
      userIds.push(user.id);
      passes.push(
        await entryPassRepository.create({
          arenaId: arena.id,
          userId: user.id,
          walletAddress: wallet,
          amountLamports: 1000,
          txSignature: `sig-${randomUUID()}`,
        }),
      );
    }
    return { arenaId: arena.id, passes };
  }

  async function passStatuses(arenaId: string) {
    return (await entryPassRepository.listByArenaId(arenaId)).map((pass) => pass.status);
  }

  // processPendingRefunds scans the shared DB while other files run, so only count calls for our own rows.
  function onchainCallsFor(filter: { onchainArenaId?: number; wallet?: string }) {
    return onchainMocks.refundArenaEntryOnchain.mock.calls.filter(
      ([id, wallet]) =>
        (filter.onchainArenaId === undefined || id === filter.onchainArenaId) &&
        (filter.wallet === undefined || wallet === filter.wallet),
    );
  }

  it("refunds every paid pass of a cancelled arena on-chain and clears its balances", async () => {
    const onchainArenaId = 900_000_000 + Math.floor(Math.random() * 1_000_000);
    const { arenaId, passes } = await seedArena("cancelled", onchainArenaId, 2);

    await processPendingRefunds();

    expect(await passStatuses(arenaId)).toEqual(["refunded", "refunded"]);
    expect(onchainCallsFor({ onchainArenaId }).map(([, wallet]) => wallet).sort()).toEqual(
      passes.map((pass) => pass.walletAddress).sort(),
    );
    expect(await arenaRepository.findById(arenaId)).toMatchObject({ prizePoolLamports: 0, activePlayersCount: 0 });
  });

  it("resumes a persisted cancellation and refunds once Solana recovers, without a match runner", async () => {
    const onchainArenaId = 902_000_000 + Math.floor(Math.random() * 1_000_000);
    const { arenaId, passes } = await seedArena("lobby", onchainArenaId, 1);
    await arenaRepository.requestCancellation(arenaId, "insufficient_players");
    onchainMocks.cancelArenaOnchain.mockRejectedValueOnce(new Error("RPC unavailable"));

    await processPendingRefunds();
    expect(await arenaRepository.getCancellationIntent(arenaId)).toBe("insufficient_players");
    expect(await passStatuses(arenaId)).toEqual(["paid"]);
    expect(onchainCallsFor({ onchainArenaId })).toHaveLength(0);

    await processPendingRefunds();
    expect(await arenaRepository.findById(arenaId)).toMatchObject({
      status: "cancelled", cancelledReason: "insufficient_players", prizePoolLamports: 0,
    });
    expect(await arenaRepository.getCancellationIntent(arenaId)).toBeUndefined();
    expect(await passStatuses(arenaId)).toEqual(["refunded"]);
    expect(onchainCallsFor({ onchainArenaId })).toEqual([[onchainArenaId, passes[0]!.walletAddress]]);
  });

  it("refunds an abandoned Autoplayer entry from its finalized pass without transaction history", async () => {
    const onchainArenaId = 903_000_000 + Math.floor(Math.random() * 1_000_000);
    const { arenaId } = await seedArena("lobby", onchainArenaId, 1);
    const authority = await import("../../onchain/arena-program.js");
    const { tryAcquireArenaCancellationLock } = await import("../../db/client.js");
    const programId = Keypair.generate().publicKey;
    const player = Keypair.generate().publicKey;
    const { arena } = authority.deriveArenaPdas(programId, new anchor.BN(onchainArenaId));
    const opponent = await userRepository.upsertByWallet(player.toBase58(), `refund-autoplayer-${randomUUID()}`);
    userIds.push(opponent.id);
    const pass = authority.deriveEntryPass(programId, arena, player);
    const decode = vi.fn().mockReturnValue({ arena, player, amountLamports: new anchor.BN(1_000), refunded: false });
    const program = vi.spyOn(authority, "buildProgram").mockReturnValue({
      program: { programId, coder: { accounts: { decode } } },
    } as unknown as ReturnType<typeof authority.buildProgram>);
    const readPass = vi.spyOn(Connection.prototype, "getAccountInfo").mockResolvedValue({
      owner: programId, data: Buffer.alloc(0), executable: false, lamports: 0,
    });
    const history = vi.spyOn(Connection.prototype, "getTransaction").mockRejectedValue(new Error("History unavailable"));
    await db.insert(schema.cs2OpponentEntries).values({
      arenaId, userId: opponent.id, walletAddress: player.toBase58(), signature: `abandoned-${randomUUID()}`,
      entryFeeLamports: 1_000, createdAt: new Date(Date.now() - 5 * 60_000),
    });
    try {
      const release = await tryAcquireArenaCancellationLock(arenaId);
      if (release === undefined) throw new Error("Expected kickoff lock");
      try {
        await processPendingRefunds();
        expect(await arenaRepository.getCancellationIntent(arenaId)).toBeUndefined();
        expect(await passStatuses(arenaId)).toEqual(["paid"]);
      } finally {
        await release();
      }

      await processPendingRefunds();
      expect(readPass).toHaveBeenCalledWith(pass, { commitment: "finalized", minContextSlot: 42 });
      expect(history).not.toHaveBeenCalled();
      expect(await arenaRepository.findById(arenaId)).toMatchObject({ status: "cancelled", prizePoolLamports: 0 });
      expect(await passStatuses(arenaId)).toEqual(["refunded", "refunded"]);
      expect(onchainCallsFor({ onchainArenaId })).toHaveLength(2);
    } finally {
      program.mockRestore();
      readPass.mockRestore();
      history.mockRestore();
      await db.delete(schema.arenaPlayers).where(eq(schema.arenaPlayers.arenaId, arenaId));
    }
  });

  it("leaves lobby and live arenas alone", async () => {
    const lobby = await seedArena("lobby", null, 1);
    const live = await seedArena("live", null, 1);

    await processPendingRefunds();

    expect(await passStatuses(lobby.arenaId)).toEqual(["paid"]);
    expect(await passStatuses(live.arenaId)).toEqual(["paid"]);
    expect(await arenaRepository.findById(live.arenaId)).toMatchObject({ prizePoolLamports: 1000, activePlayersCount: 1 });
  });

  it("refunds the full paid entry when the arena lacks a second player", async () => {
    const { arenaId, passes } = await seedArena("cancelled", null, 1);
    await db.update(schema.arenas).set({ cancelledReason: "insufficient_players" }).where(eq(schema.arenas.id, arenaId));
    await processPendingRefunds();
    expect(await entryPassRepository.listByArenaId(arenaId)).toEqual([
      expect.objectContaining({ id: passes[0]!.id, amountLamports: 1000, status: "refunded" }),
    ]);
    expect(await arenaRepository.findById(arenaId)).toMatchObject({ prizePoolLamports: 0, activePlayersCount: 0 });
  });

  it("keeps a failed wallet paid, skips clearing balances, and finishes on the next run", async () => {
    const onchainArenaId = 900_000_000 + Math.floor(Math.random() * 1_000_000);
    const { arenaId, passes } = await seedArena("cancelled", onchainArenaId, 2);
    const healthy = await seedArena("cancelled", onchainArenaId + 1, 1);
    const failingWallet = passes[0]!.walletAddress;
    const succeedingWallet = passes[1]!.walletAddress;
    onchainMocks.refundArenaEntryOnchain.mockImplementation(async (_id: number, wallet: string) => {
      if (wallet === failingWallet) throw new Error("rpc unavailable");
    });

    await processPendingRefunds();

    const afterFirst = await entryPassRepository.listByArenaId(arenaId);
    expect(afterFirst.find((pass) => pass.walletAddress === failingWallet)?.status).toBe("paid");
    expect(afterFirst.find((pass) => pass.walletAddress !== failingWallet)?.status).toBe("refunded");
    expect(await arenaRepository.findById(arenaId)).toMatchObject({ prizePoolLamports: 2000, activePlayersCount: 2 });
    // Another arena's failure doesn't hold this one back.
    expect(await passStatuses(healthy.arenaId)).toEqual(["refunded"]);
    expect(await arenaRepository.findById(healthy.arenaId)).toMatchObject({ prizePoolLamports: 0, activePlayersCount: 0 });

    onchainMocks.refundArenaEntryOnchain.mockResolvedValue(undefined);
    await processPendingRefunds();

    expect(await passStatuses(arenaId)).toEqual(["refunded", "refunded"]);
    expect(await arenaRepository.findById(arenaId)).toMatchObject({ prizePoolLamports: 0, activePlayersCount: 0 });
    // A wallet refunded in the first run is never refunded on-chain again.
    expect(onchainCallsFor({ wallet: succeedingWallet })).toHaveLength(1);
  });

  it("refunds an off-chain arena's passes without an on-chain call", async () => {
    const { arenaId, passes } = await seedArena("cancelled", null, 1);

    await processPendingRefunds();

    expect(await passStatuses(arenaId)).toEqual(["refunded"]);
    expect(onchainCallsFor({ wallet: passes[0]!.walletAddress })).toEqual([]);
  });
});
