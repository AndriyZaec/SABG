import { createECDH } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSignInMessage } from "@arena/auth";
import type { Arena, ArenaPlayer, EntryPass, Match, Prediction, PredictionRound, SoccerMatch, User, WalletNonceResponse } from "@arena/contracts";

const pushKey = createECDH("prime256v1");
pushKey.setPrivateKey(Buffer.alloc(32, 1));
const PUSH_P256DH = pushKey.getPublicKey().toString("base64url");
const PUSH_AUTH = Buffer.alloc(16).toString("base64url");

vi.mock("../../db/repositories/user.repository.js", () => ({
  userRepository: { upsertByWallet: vi.fn(), findById: vi.fn() },
}));
vi.mock("../../db/repositories/match.repository.js", () => ({
  matchRepository: { list: vi.fn(), findById: vi.fn() },
}));
vi.mock("../../db/repositories/arena.repository.js", () => ({
  arenaRepository: { findById: vi.fn(), getCancellationIntent: vi.fn(), ensureOnchain: vi.fn(), bumpActivePlayers: vi.fn(), bumpPrizePool: vi.fn(), listByMatchId: vi.fn() },
}));
vi.mock("../../db/repositories/arena-player.repository.js", () => ({
  arenaPlayerRepository: { join: vi.fn() },
}));
vi.mock("../../db/repositories/prediction-round.repository.js", () => ({
  predictionRoundRepository: { findById: vi.fn(), listByArenaId: vi.fn() },
}));
vi.mock("../../db/repositories/prediction.repository.js", () => ({
  predictionRepository: { listByRoundId: vi.fn() },
}));
vi.mock("../../db/repositories/entry-pass.repository.js", () => ({
  entryPassRepository: { create: vi.fn() },
}));
vi.mock("../../db/repositories/push-subscription.repository.js", () => ({
  PushSubscriptionConflictError: class extends Error {},
  PushSubscriptionLimitError: class extends Error {},
  pushSubscriptionRepository: { upsert: vi.fn() },
}));
vi.mock("../../db/repositories/cs2-series-follow.repository.js", () => ({
  cs2SeriesFollowRepository: { follow: vi.fn() },
}));
vi.mock("../../db/repositories/series.repository.js", () => ({
  seriesRepository: { findById: vi.fn() },
}));
vi.mock("../../onchain/index.js", () => ({
  buildEntryTx: vi.fn(),
  isOnchainArenaProvisioningEnabled: vi.fn(),
  isValidSolanaWalletAddress: vi.fn(),
  submitEntryTx: vi.fn(),
  verifyPreparedEntryTransaction: vi.fn(),
}));

const { userRepository } = await import("../../db/repositories/user.repository.js");
const { matchRepository } = await import("../../db/repositories/match.repository.js");
const { arenaRepository } = await import("../../db/repositories/arena.repository.js");
const { arenaPlayerRepository } = await import("../../db/repositories/arena-player.repository.js");
const { predictionRoundRepository } = await import("../../db/repositories/prediction-round.repository.js");
const { predictionRepository } = await import("../../db/repositories/prediction.repository.js");
const { entryPassRepository } = await import("../../db/repositories/entry-pass.repository.js");
const { pushSubscriptionRepository, PushSubscriptionConflictError, PushSubscriptionLimitError } =
  await import("../../db/repositories/push-subscription.repository.js");
const { cs2SeriesFollowRepository } = await import("../../db/repositories/cs2-series-follow.repository.js");
const { seriesRepository } = await import("../../db/repositories/series.repository.js");
const { buildEntryTx, isOnchainArenaProvisioningEnabled, isValidSolanaWalletAddress, verifyPreparedEntryTransaction } = await import("../../onchain/index.js");
const { createRestRouter } = await import("../rest.js");
const { issueToken } = await import("../auth.js");
const { gatewayConfig } = await import("../config.js");

const ARENA_ID = "arena-1";
const MATCH_ID = "match-1";

function fakeMatch(overrides: Partial<SoccerMatch> = {}): SoccerMatch {
  return {
    id: MATCH_ID,
    discipline: "soccer",
    homeTeam: "A",
    awayTeam: "B",
    startTime: "2024-01-01T00:00:00.000Z",
    status: "live",
    currentMinute: 10,
    period: "first_half",
    score: { home: 0, away: 0 },
    ...overrides,
  };
}

function fakeArena(overrides: Partial<Arena> = {}): Arena {
  return {
    id: ARENA_ID,
    matchId: MATCH_ID,
    status: "lobby",
    mode: "hardcore",
    activePlayersCount: 0,
    entryFeeLamports: 1000,
    prizePoolLamports: 0,
    escrowAccount: "Escrow1",
    ...overrides,
  };
}

function fakeRound(overrides: Partial<PredictionRound> = {}): PredictionRound {
  return {
    id: "round-1",
    arenaId: ARENA_ID,
    matchId: MATCH_ID,
    discipline: "soccer",
    windowStartMinute: 0,
    windowEndMinute: 5,
    question: "Will there be a shot?",
    targetEventType: "shot",
    targetTeam: "any",
    settlementCondition: {
      discipline: "soccer",
      targetEventType: "shot",
      targetTeam: "any",
      windowStartMinute: 0,
      windowEndMinute: 5,
      resolve: "event_in_window",
    },
    status: "open",
    ...overrides,
  };
}

describe("REST gateway routes", () => {
  let httpServer: HttpServer;
  let baseUrl: string;
  let runtimeLookup: { getRuntime: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(isOnchainArenaProvisioningEnabled).mockReturnValue(false);
    vi.mocked(isValidSolanaWalletAddress).mockResolvedValue(true);
    vi.mocked(verifyPreparedEntryTransaction).mockResolvedValue({ ok: true, blockhashRefreshed: false });
    runtimeLookup = { getRuntime: vi.fn().mockReturnValue(undefined) };

    const app = express();
    app.use(express.json());
    app.use("/api", createRestRouter(runtimeLookup as never));

    httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    baseUrl = `http://localhost:${(httpServer.address() as AddressInfo).port}/api`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  describe("POST /auth/nonce + /auth/wallet", () => {
    const signIn = async (secretKey: Uint8Array, walletAddress: string, message: string) => {
      const signature = bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secretKey));
      return fetch(`${baseUrl}/auth/wallet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ walletAddress, message, signature }),
      });
    };

    const nonceFor = async (walletAddress: string): Promise<WalletNonceResponse> => {
      const res = await fetch(`${baseUrl}/auth/nonce`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ walletAddress }),
      });
      expect(res.status).toBe(200);
      return await res.json() as WalletNonceResponse;
    };

    it("verifies a signed nonce, upserts the user, and returns a token", async () => {
      const kp = nacl.sign.keyPair();
      const walletAddress = bs58.encode(kp.publicKey);
      const user: User = { id: "u1", walletAddress, username: "fan_wallet" };
      vi.mocked(userRepository.upsertByWallet).mockResolvedValue(user);

      const { message, expiresAt } = await nonceFor(walletAddress);
      expect(message).toContain(`${gatewayConfig.auth.signInDomain} wants you to sign in`);
      expect(message).toContain(`Expiration Time: ${expiresAt}`);
      const res = await signIn(kp.secretKey, walletAddress, message);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { token: string; user: User };
      expect(body.user).toEqual(user);
      expect(typeof body.token).toBe("string");
    });

    it("401s on a signature from a different wallet", async () => {
      const kp = nacl.sign.keyPair();
      const other = nacl.sign.keyPair();
      const walletAddress = bs58.encode(kp.publicKey);
      const { message } = await nonceFor(walletAddress);
      const res = await signIn(other.secretKey, walletAddress, message);
      expect(res.status).toBe(401);
    });

    it("401s when no nonce was issued (replay/forgery)", async () => {
      const kp = nacl.sign.keyPair();
      const walletAddress = bs58.encode(kp.publicKey);
      const message = buildSignInMessage({ domain: "test", address: walletAddress, nonce: "never-issued" });
      const res = await signIn(kp.secretKey, walletAddress, message);
      expect(res.status).toBe(401);
    });

    it("400s when walletAddress is missing", async () => {
      const res = await fetch(`${baseUrl}/auth/wallet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
    });

    it.each([{}, { walletAddress: 42 }, { walletAddress: [] }, { walletAddress: "" }])(
      "rejects a malformed nonce request: %j",
      async (body) => {
        const res = await fetch(`${baseUrl}/auth/nonce`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(400);
        expect(isValidSolanaWalletAddress).not.toHaveBeenCalled();
      },
    );

    it("rejects an invalid Solana address before issuing a nonce", async () => {
      vi.mocked(isValidSolanaWalletAddress).mockResolvedValue(false);
      const res = await fetch(`${baseUrl}/auth/nonce`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ walletAddress: "not-a-wallet" }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "bad_request", message: "walletAddress is not a valid Solana address",
      });
    });

    it("rejects a nonce request without a JSON body", async () => {
      const res = await fetch(`${baseUrl}/auth/nonce`, { method: "POST" });
      expect(res.status).toBe(400);
      expect(isValidSolanaWalletAddress).not.toHaveBeenCalled();
    });

    it("returns a retryable 503 when the nonce store reaches capacity", async () => {
      const { issueNonce, consumeNonce } = await import("../nonce-store.js");
      const wallets: string[] = [];
      try {
        for (let index = 0; index < 10_000; index += 1) {
          const wallet = `capacity-test-${index}`;
          if (issueNonce(wallet, "test") === undefined) break;
          wallets.push(wallet);
        }
        const res = await fetch(`${baseUrl}/auth/nonce`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ walletAddress: bs58.encode(nacl.sign.keyPair().publicKey) }),
        });
        expect(res.status).toBe(503);
        expect(res.headers.get("retry-after")).toBe("60");
        expect(await res.json()).toEqual({
          error: "nonce_store_full", message: "Sign-in temporarily unavailable; try again later",
        });
      } finally {
        // Release this test's records by consuming their current challenges.
        for (const wallet of wallets) {
          const challenge = issueNonce(wallet, "test")!;
          consumeNonce(wallet, challenge.message);
        }
      }
    });

    it.each([
      "domain", "address", "statement", "nonce", "issuedAt", "expiration", "extraText",
    ])("rejects a correctly signed message with altered %s, then accepts the original", async (field) => {
      const kp = nacl.sign.keyPair();
      const walletAddress = bs58.encode(kp.publicKey);
      const { message } = await nonceFor(walletAddress);
      const lines = message.split("\n");
      switch (field) {
        case "domain": lines[0] = "other.app wants you to sign in with your Solana account:"; break;
        case "address": lines[1] = bs58.encode(nacl.sign.keyPair().publicKey); break;
        case "statement": lines[3] = "A different statement."; break;
        case "nonce": lines[5] = `${lines[5]}extra`; break;
        case "issuedAt": lines[6] = "Issued At: 2000-01-01T00:00:00.000Z"; break;
        case "expiration": lines[7] = "Expiration Time: 2099-01-01T00:00:00.000Z"; break;
        case "extraText": lines.push("Extra text"); break;
      }
      expect((await signIn(kp.secretKey, walletAddress, lines.join("\n"))).status).toBe(401);
      expect(userRepository.upsertByWallet).not.toHaveBeenCalled();

      vi.mocked(userRepository.upsertByWallet).mockResolvedValue({ id: "u1", walletAddress, username: "fan" });
      expect((await signIn(kp.secretKey, walletAddress, message)).status).toBe(200);
      expect((await signIn(kp.secretKey, walletAddress, message)).status).toBe(401);
      expect(userRepository.upsertByWallet).toHaveBeenCalledTimes(1);
    });

    it("rejects malformed sign-in fields without creating a session", async () => {
      const walletAddress = bs58.encode(nacl.sign.keyPair().publicKey);
      for (const body of [
        { walletAddress: 42, message: "text", signature: "text" },
        { walletAddress, message: {}, signature: "text" },
        { walletAddress, message: "text", signature: [] },
      ]) {
        const res = await fetch(`${baseUrl}/auth/wallet`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
        expect(res.status).toBe(400);
      }
      expect((await fetch(`${baseUrl}/auth/wallet`, { method: "POST" })).status).toBe(400);
      expect(userRepository.upsertByWallet).not.toHaveBeenCalled();
    });

    it("rejects a correctly signed challenge at its server-defined expiration", async () => {
      const kp = nacl.sign.keyPair();
      const walletAddress = bs58.encode(kp.publicKey);
      const { message, expiresAt } = await nonceFor(walletAddress);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(expiresAt));
      try {
        expect((await signIn(kp.secretKey, walletAddress, message)).status).toBe(401);
        expect(userRepository.upsertByWallet).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });
  });

  describe("GET /matches and /matches/:id", () => {
    it("returns {matches} for the list route", async () => {
      const matches = [fakeMatch()];
      vi.mocked(matchRepository.list).mockResolvedValue(matches);

      const res = await fetch(`${baseUrl}/matches`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ matches });
    });

    it("returns a bare Match (not {match}) for /matches/:id", async () => {
      const match = fakeMatch();
      vi.mocked(matchRepository.findById).mockResolvedValue(match);

      const res = await fetch(`${baseUrl}/matches/${MATCH_ID}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(match);
    });

    it("404s with an ApiError for an unknown match id", async () => {
      vi.mocked(matchRepository.findById).mockResolvedValue(undefined);

      const res = await fetch(`${baseUrl}/matches/unknown`);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("not_found");
    });
  });

  describe("GET /arenas?matchId=", () => {
    it("400s when matchId is missing", async () => {
      const res = await fetch(`${baseUrl}/arenas`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("bad_request");
    });

    it("returns the arena(s) running against the given matchId", async () => {
      const arena = fakeArena();
      vi.mocked(arenaRepository.listByMatchId).mockResolvedValue([arena]);

      const res = await fetch(`${baseUrl}/arenas?matchId=${MATCH_ID}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ arenas: [arena] });
      expect(arenaRepository.listByMatchId).toHaveBeenCalledWith(MATCH_ID);
    });

    it("returns an empty list when no arena exists for that match", async () => {
      vi.mocked(arenaRepository.listByMatchId).mockResolvedValue([]);

      const res = await fetch(`${baseUrl}/arenas?matchId=${MATCH_ID}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ arenas: [] });
    });
  });

  describe("GET /arenas/:id", () => {
    it("404s when the arena doesn't exist", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(undefined);
      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}`);
      expect(res.status).toBe(404);
    });

    it("omits matchState/currentRound when no runtime is registered for the arena", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena());
      vi.mocked(matchRepository.findById).mockResolvedValue(fakeMatch());
      runtimeLookup.getRuntime.mockReturnValue(undefined);

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}`);
      const body = (await res.json()) as { arena: Arena };
      expect(body.arena.mode).toBe("hardcore");
      expect(body).not.toHaveProperty("matchState");
      expect(body).not.toHaveProperty("currentRound");
    });

    it("includes matchState/currentRound when a runtime is registered", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena());
      const match = fakeMatch();
      vi.mocked(matchRepository.findById).mockResolvedValue(match);
      const matchState = {
        matchId: MATCH_ID,
        period: "first_half" as const,
        currentMinute: 10,
        score: { home: 0, away: 0 },
        shots: { home: 0, away: 0 },
        corners: { home: 0, away: 0 },
        cards: { home: 0, away: 0 },
      };
      runtimeLookup.getRuntime.mockReturnValue({ matchState, currentRound: undefined });

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}`);
      const body = (await res.json()) as { matchState: unknown };
      expect(body.matchState).toEqual(matchState);
    });
  });

  describe("POST /arenas/:id/entry", () => {
    it("401s without an auth token", async () => {
      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/entry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txSignature: "sig" }),
      });
      expect(res.status).toBe(401);
    });

    it("409s when the arena has already started (not in lobby)", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena({ status: "live" }));
      const token = issueToken("u1");

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/entry`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ txSignature: "sig" }),
      });
      expect(res.status).toBe(409);
    });

    it("rejects the unverified legacy flow for an already provisioned arena", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena({ onchainArenaId: 42 }));
      vi.mocked(userRepository.findById).mockResolvedValue({
        id: "u1",
        walletAddress: "wallet1",
        username: "fan_wallet",
      });

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/entry`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issueToken("u1")}` },
        body: JSON.stringify({ txSignature: "unverified" }),
      });

      expect(res.status).toBe(409);
      expect(entryPassRepository.create).not.toHaveBeenCalled();
    });

    it("joins the arena and calls the runtime's join on success", async () => {
      const arena = fakeArena();
      vi.mocked(arenaRepository.findById).mockResolvedValue(arena);
      const user: User = { id: "u1", walletAddress: "wallet1", username: "fan_wallet" };
      vi.mocked(userRepository.findById).mockResolvedValue(user);
      const entryPass: EntryPass = {
        id: "entry-1",
        arenaId: ARENA_ID,
        userId: "u1",
        walletAddress: "wallet1",
        amountLamports: 1000,
        txSignature: "sig",
        status: "paid",
        purchasedAt: "2024-01-01T00:00:00.000Z",
      };
      vi.mocked(entryPassRepository.create).mockResolvedValue(entryPass);
      const player: ArenaPlayer = {
        id: "player-1",
        arenaId: ARENA_ID,
        userId: "u1",
        status: "active",
        score: 0,
        joinedAt: "2024-01-01T00:00:00.000Z",
      };
      vi.mocked(arenaPlayerRepository.join).mockResolvedValue(player);
      const runtimeJoin = vi.fn();
      runtimeLookup.getRuntime.mockReturnValue({ join: runtimeJoin });

      const token = issueToken("u1");
      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/entry`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ txSignature: "sig" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { entryPassId: string; player: ArenaPlayer };
      expect(body.entryPassId).toBe("entry-1");
      expect(body.player).toEqual(player);
      expect(arenaRepository.bumpActivePlayers).toHaveBeenCalledWith(ARENA_ID, 1);
      expect(arenaRepository.bumpPrizePool).toHaveBeenCalledWith(ARENA_ID, 1000);
      expect(runtimeJoin).toHaveBeenCalledWith("u1", "fan_wallet", player.joinedAt);
    });
  });

  describe("POST /arenas/:id/entry/prepare", () => {
    it("rejects an invalid wallet before spending authority SOL", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena());
      vi.mocked(isValidSolanaWalletAddress).mockResolvedValue(false);

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/entry/prepare`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ walletAddress: "invalid" }),
      });

      expect(res.status).toBe(400);
      expect(arenaRepository.ensureOnchain).not.toHaveBeenCalled();
    });

    it("provisions lazily before building the first real entry transaction", async () => {
      const arena = fakeArena();
      const provisioned = fakeArena({ onchainArenaId: 42, escrowAccount: "Escrow42" });
      vi.mocked(arenaRepository.findById).mockResolvedValue(arena);
      vi.mocked(arenaRepository.ensureOnchain).mockResolvedValue(provisioned);
      vi.mocked(buildEntryTx).mockResolvedValue("unsigned-transaction");

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/entry/prepare`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ walletAddress: "11111111111111111111111111111111" }),
      });

      expect(res.status).toBe(200);
      expect(arenaRepository.ensureOnchain).toHaveBeenCalledWith(ARENA_ID);
      expect(buildEntryTx).toHaveBeenCalledWith(42, "11111111111111111111111111111111");
    });
  });

  describe("POST /rounds/:id/answer", () => {
    it("401s without an auth token", async () => {
      const res = await fetch(`${baseUrl}/rounds/r1/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answer: "yes" }),
      });
      expect(res.status).toBe(401);
    });

    it("400s for an invalid answer value", async () => {
      const token = issueToken("u1");
      const res = await fetch(`${baseUrl}/rounds/r1/answer`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ answer: "maybe" }),
      });
      expect(res.status).toBe(400);
    });

    it("404s when the round doesn't exist", async () => {
      vi.mocked(predictionRoundRepository.findById).mockResolvedValue(undefined);
      const token = issueToken("u1");
      const res = await fetch(`${baseUrl}/rounds/r1/answer`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ answer: "yes" }),
      });
      expect(res.status).toBe(404);
    });

    it("409s when the runtime reports the round is locked", async () => {
      const round = { arenaId: ARENA_ID, id: "r1" } as PredictionRound;
      vi.mocked(predictionRoundRepository.findById).mockResolvedValue(round);
      const submitAnswer = vi.fn().mockReturnValue({ ok: false, reason: "round_locked" });
      runtimeLookup.getRuntime.mockReturnValue({ submitAnswer });

      const token = issueToken("u1");
      const res = await fetch(`${baseUrl}/rounds/r1/answer`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ answer: "yes" }),
      });
      expect(res.status).toBe(409);
    });

    it("403s when the runtime reports the player is eliminated", async () => {
      const round = { arenaId: ARENA_ID, id: "r1" } as PredictionRound;
      vi.mocked(predictionRoundRepository.findById).mockResolvedValue(round);
      const submitAnswer = vi.fn().mockReturnValue({ ok: false, reason: "eliminated" });
      runtimeLookup.getRuntime.mockReturnValue({ submitAnswer });

      const token = issueToken("u1");
      const res = await fetch(`${baseUrl}/rounds/r1/answer`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ answer: "yes" }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: "eliminated",
        message: "Eliminated players cannot submit predictions",
      });
    });

    it("403s when the runtime reports the user is not an arena participant", async () => {
      const round = { arenaId: ARENA_ID, id: "r1" } as PredictionRound;
      vi.mocked(predictionRoundRepository.findById).mockResolvedValue(round);
      const submitAnswer = vi.fn().mockReturnValue({ ok: false, reason: "not_participant" });
      runtimeLookup.getRuntime.mockReturnValue({ submitAnswer });

      const token = issueToken("u1");
      const res = await fetch(`${baseUrl}/rounds/r1/answer`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ answer: "yes" }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: "not_participant",
        message: "Only active arena participants can submit predictions",
      });
    });

    it("200s with the receivedAt echoed back on success", async () => {
      const round = { arenaId: ARENA_ID, id: "r1" } as PredictionRound;
      vi.mocked(predictionRoundRepository.findById).mockResolvedValue(round);
      const submitAnswer = vi.fn().mockReturnValue({ ok: true, receivedAt: "2024-01-01T00:00:05.000Z" });
      runtimeLookup.getRuntime.mockReturnValue({ submitAnswer });

      const token = issueToken("u1");
      const res = await fetch(`${baseUrl}/rounds/r1/answer`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ answer: "yes" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ roundId: "r1", answer: "yes", receivedAt: "2024-01-01T00:00:05.000Z" });
      expect(submitAnswer).toHaveBeenCalledWith("u1", "r1", "yes");
    });
  });

  describe("GET /arenas/:id/leaderboard", () => {
    it("404s when the arena doesn't exist", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(undefined);
      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/leaderboard`);
      expect(res.status).toBe(404);
    });

    it("returns entries and omits winners when the arena hasn't finished", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena());
      const entries = [{ userId: "u1", username: "u", status: "active" as const, score: 1, missedCount: 0, joinedAt: "t" }];
      runtimeLookup.getRuntime.mockReturnValue({
        leaderboardSnapshot: () => entries,
        finalWinners: () => undefined,
      });

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/leaderboard`);
      const body = await res.json();
      expect(body).toEqual({ entries });
    });

    it("includes winners once the arena has finished", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena());
      runtimeLookup.getRuntime.mockReturnValue({
        leaderboardSnapshot: () => [],
        finalWinners: () => ["u1"],
      });

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/leaderboard`);
      const body = (await res.json()) as { winners?: string[] };
      expect(body.winners).toEqual(["u1"]);
    });
  });

  describe("GET /arenas/:id/rounds", () => {
    it("404s when the arena doesn't exist", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(undefined);
      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/rounds`);
      expect(res.status).toBe(404);
    });

    it("includes predictions for a settled round", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena());
      const settledRound = fakeRound({ status: "settled", correctAnswer: "yes" });
      vi.mocked(predictionRoundRepository.listByArenaId).mockResolvedValue([settledRound]);
      const prediction: Prediction = {
        id: "p1",
        roundId: settledRound.id,
        userId: "u1",
        answer: "yes",
        answeredAt: "2024-01-01T00:00:00.000Z",
        receivedAt: "2024-01-01T00:00:00.000Z",
        result: "correct",
      };
      vi.mocked(predictionRepository.listByRoundId).mockResolvedValue([prediction]);

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/rounds`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { rounds: { round: PredictionRound; predictions: Prediction[] }[] };
      expect(body.rounds).toEqual([{ round: settledRound, predictions: [prediction] }]);
      expect(predictionRepository.listByRoundId).toHaveBeenCalledWith(settledRound.id);
    });

    it("omits predictions (empty array) for an open or locked round — never revealed before settle", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena());
      const openRound = fakeRound({ id: "round-open", status: "open" });
      const lockedRound = fakeRound({ id: "round-locked", status: "locked" });
      vi.mocked(predictionRoundRepository.listByArenaId).mockResolvedValue([openRound, lockedRound]);

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/rounds`);
      const body = (await res.json()) as { rounds: { round: PredictionRound; predictions: Prediction[] }[] };
      expect(body.rounds).toEqual([
        { round: openRound, predictions: [] },
        { round: lockedRound, predictions: [] },
      ]);
      expect(predictionRepository.listByRoundId).not.toHaveBeenCalled();
    });

    it("returns an empty rounds list when the arena has no rounds yet", async () => {
      vi.mocked(arenaRepository.findById).mockResolvedValue(fakeArena());
      vi.mocked(predictionRoundRepository.listByArenaId).mockResolvedValue([]);

      const res = await fetch(`${baseUrl}/arenas/${ARENA_ID}/rounds`);
      expect(await res.json()).toEqual({ rounds: [] });
    });
  });

  describe("POST /push/subscribe", () => {
    it.each([
      [new PushSubscriptionConflictError("Push endpoint belongs to another user"), "push_subscription_conflict"],
      [new PushSubscriptionLimitError("Push subscription limit reached"), "push_subscription_limit"],
    ])("distinguishes endpoint ownership from the subscription limit: %s", async (error, code) => {
      vi.mocked(pushSubscriptionRepository.upsert).mockRejectedValue(error);
      const res = await fetch(`${baseUrl}/push/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issueToken("u1")}` },
        body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/1", p256dh: PUSH_P256DH, auth: PUSH_AUTH }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: code, message: error.message });
    });

    it("saves a push subscription for the authenticated user", async () => {
      vi.mocked(pushSubscriptionRepository.upsert).mockResolvedValue(undefined);
      const res = await fetch(`${baseUrl}/push/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issueToken("u1")}` },
        body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/1", p256dh: PUSH_P256DH, auth: PUSH_AUTH }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ subscribed: true });
      expect(pushSubscriptionRepository.upsert).toHaveBeenCalledWith("u1", {
        endpoint: "https://fcm.googleapis.com/fcm/send/1",
        p256dh: PUSH_P256DH,
        auth: PUSH_AUTH,
      });
    });

    it("rejects a request missing a required field", async () => {
      const res = await fetch(`${baseUrl}/push/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issueToken("u1")}` },
        body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/1", p256dh: PUSH_P256DH }),
      });
      expect(res.status).toBe(400);
      expect(pushSubscriptionRepository.upsert).not.toHaveBeenCalled();
    });

    it("rejects an unauthenticated request", async () => {
      const res = await fetch(`${baseUrl}/push/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/1", p256dh: PUSH_P256DH, auth: PUSH_AUTH }),
      });
      expect(res.status).toBe(401);
    });
  });

  describe("POST /cs2/series/:id/follow", () => {
    it("records the authenticated user's follow for the series", async () => {
      vi.mocked(seriesRepository.findById).mockResolvedValue({
        id: "series-1",
        gridSeriesId: "grid-1",
        format: 3,
        scheduledStartTime: "2026-01-01T00:00:00.000Z",
        status: "active",
        priority: false,
        skipRequested: false,
      });
      vi.mocked(cs2SeriesFollowRepository.follow).mockResolvedValue(undefined);
      const res = await fetch(`${baseUrl}/cs2/series/series-1/follow`, {
        method: "POST",
        headers: { authorization: `Bearer ${issueToken("u1")}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ followed: true });
      expect(cs2SeriesFollowRepository.follow).toHaveBeenCalledWith("u1", "series-1");
    });

    it("404s for an unknown series instead of a raw DB error", async () => {
      vi.mocked(seriesRepository.findById).mockResolvedValue(undefined);
      const res = await fetch(`${baseUrl}/cs2/series/missing/follow`, {
        method: "POST",
        headers: { authorization: `Bearer ${issueToken("u1")}` },
      });
      expect(res.status).toBe(404);
      expect(cs2SeriesFollowRepository.follow).not.toHaveBeenCalled();
    });

    it("rejects an unauthenticated request", async () => {
      const res = await fetch(`${baseUrl}/cs2/series/series-1/follow`, { method: "POST" });
      expect(res.status).toBe(401);
    });
  });

  it("404s with an ApiError for an unmatched route", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });
});
