import { randomUUID } from "node:crypto";
import dotenv from "dotenv";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Cs2GameSnapshot, MatchSignal } from "@arena/contracts";
import type { Cs2ArenaRuntime } from "../arena-runtime.js";
import type { Cs2SeriesSnapshot } from "../series-snapshot.js";
import { beginEntrySubmission } from "../../gateway/entry-prepare-store.js";

dotenv.config();

const RUN = Boolean(process.env["DATABASE_URL"]);

const pushMocks = vi.hoisted(() => ({ sendPushToUser: vi.fn() }));
vi.mock("../../push/service.js", () => ({ sendPushToUser: pushMocks.sendPushToUser }));

const MIN = 60_000;
function clockFrom(anchorIso: string): (offsetMinutes: number) => string {
  return (offsetMinutes: number) => new Date(Date.parse(anchorIso) + offsetMinutes * MIN).toISOString();
}

function snapshot(
  teamIds: readonly [string, string],
  opts: { teams?: [number, number]; hasLiveGame?: boolean; finished?: boolean; mapNames?: string[]; mapScores?: Cs2SeriesSnapshot["mapScores"] },
): Cs2SeriesSnapshot {
  const [a, b] = opts.teams ?? [0, 0];
  return {
    format: 3,
    finished: opts.finished ?? false,
    hasLiveGame: opts.hasLiveGame ?? false,
    mapNames: opts.mapNames ?? [],
    ...(opts.mapScores !== undefined ? { mapScores: opts.mapScores } : {}),
    teams: [
      { teamId: teamIds[0], name: "Team A", score: a, won: false },
      { teamId: teamIds[1], name: "Team B", score: b, won: false },
    ],
  };
}

describe.skipIf(!RUN)("Cs2SeriesOrchestrator (integration, requires DATABASE_URL)", () => {
  let db: typeof import("../../db/client.js")["db"];
  let schema: typeof import("../../db/schema.js");
  let seriesRepository: typeof import("../../db/repositories/series.repository.js")["seriesRepository"];
  let arenaRepository: typeof import("../../db/repositories/arena.repository.js")["arenaRepository"];
  let matchRepository: typeof import("../../db/repositories/match.repository.js")["matchRepository"];
  let cs2IdentityRepository: typeof import("../../db/repositories/cs2-identity.repository.js")["cs2IdentityRepository"];
  let entryPassRepository: typeof import("../../db/repositories/entry-pass.repository.js")["entryPassRepository"];
  let predictionRoundRepository: typeof import("../../db/repositories/prediction-round.repository.js")["predictionRoundRepository"];
  let WriteQueue: typeof import("../../gateway/stores/write-queue.js")["WriteQueue"];
  let Cs2SeriesOrchestrator: typeof import("../series-orchestrator.js")["Cs2SeriesOrchestrator"];
  let userRepository: typeof import("../../db/repositories/user.repository.js")["userRepository"];
  let cs2SeriesFollowRepository: typeof import("../../db/repositories/cs2-series-follow.repository.js")["cs2SeriesFollowRepository"];
  let payoutService: typeof import("../../payout/index.js")["payoutService"];
  let arenaPlayerRepository: typeof import("../../db/repositories/arena-player.repository.js")["arenaPlayerRepository"];

  const arenaIds: string[] = [];
  const matchIds: string[] = [];
  const seriesIds: string[] = [];
  const userIds: string[] = [];
  const teamIds: string[] = [];
  const competitionIds: string[] = [];

  beforeAll(async () => {
    ({ db } = await import("../../db/client.js"));
    schema = await import("../../db/schema.js");
    ({ seriesRepository } = await import("../../db/repositories/series.repository.js"));
    ({ arenaRepository } = await import("../../db/repositories/arena.repository.js"));
    ({ matchRepository } = await import("../../db/repositories/match.repository.js"));
    ({ cs2IdentityRepository } = await import("../../db/repositories/cs2-identity.repository.js"));
    ({ entryPassRepository } = await import("../../db/repositories/entry-pass.repository.js"));
    ({ predictionRoundRepository } = await import("../../db/repositories/prediction-round.repository.js"));
    ({ WriteQueue } = await import("../../gateway/stores/write-queue.js"));
    ({ Cs2SeriesOrchestrator } = await import("../series-orchestrator.js"));
    ({ userRepository } = await import("../../db/repositories/user.repository.js"));
    ({ cs2SeriesFollowRepository } = await import("../../db/repositories/cs2-series-follow.repository.js"));
    ({ payoutService } = await import("../../payout/index.js"));
    ({ arenaPlayerRepository } = await import("../../db/repositories/arena-player.repository.js"));
  });

  beforeEach(() => {
    pushMocks.sendPushToUser.mockReset();
    pushMocks.sendPushToUser.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    if (db === undefined) return;
    for (const arenaId of arenaIds) {
      const rounds = await db
        .select({ id: schema.predictionRounds.id })
        .from(schema.predictionRounds)
        .where(eq(schema.predictionRounds.arenaId, arenaId));
      for (const round of rounds) {
        await db.delete(schema.predictions).where(eq(schema.predictions.roundId, round.id));
      }
      await db.delete(schema.predictionRounds).where(eq(schema.predictionRounds.arenaId, arenaId));
      await db.delete(schema.arenaPlayers).where(eq(schema.arenaPlayers.arenaId, arenaId));
      await db.delete(schema.arenaResults).where(eq(schema.arenaResults.arenaId, arenaId));
      await db.delete(schema.entryPasses).where(eq(schema.entryPasses.arenaId, arenaId));
      await db.delete(schema.arenas).where(eq(schema.arenas.id, arenaId));
    }
    for (const matchId of matchIds) await db.delete(schema.matches).where(eq(schema.matches.id, matchId));
    for (const seriesId of seriesIds) await db.delete(schema.series).where(eq(schema.series.id, seriesId));
    for (const teamId of teamIds) await db.delete(schema.cs2Teams).where(eq(schema.cs2Teams.id, teamId));
    for (const competitionId of competitionIds) await db.delete(schema.cs2Competitions).where(eq(schema.cs2Competitions.id, competitionId));
    for (const userId of userIds) await db.delete(schema.users).where(eq(schema.users.id, userId));
  });

  async function synchronizeTestTeams(seriesId: string): Promise<readonly [string, string]> {
    const suffix = randomUUID();
    const identities = await cs2IdentityRepository.synchronizeSeriesTeams(seriesId, [
      { gridTeamId: `grid-a-${suffix}`, name: "Team A", score: 0 },
      { gridTeamId: `grid-b-${suffix}`, name: "Team B", score: 0 },
    ]);
    const ids = [identities[0].teamId, identities[1].teamId] as const;
    teamIds.push(...ids);
    return ids;
  }

  it("opens new arenas as classic and restores a lobby arena with its stored mode", async () => {
    const at = clockFrom(new Date(Date.now()).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3, scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const ids = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const opened: Cs2ArenaRuntime[] = [];
    const orchestrator = await Cs2SeriesOrchestrator.create(series, {
      writeQueue, entryFeeLamports: 1000, onArenaOpened: (_id, runtime) => opened.push(runtime),
    });
    await orchestrator.poll(snapshot(ids, {}), at(-10));
    await writeQueue.drain();
    const match = (await matchRepository.findBySeriesMatchIndex(series.id, 1))!;
    matchIds.push(match.id);
    const arena = (await arenaRepository.findByMatchId(match.id))!;
    arenaIds.push(arena.id);
    expect(arena.mode).toBe("classic");
    expect(opened.map((runtime) => runtime.mode)).toEqual(["classic"]);

    await db.update(schema.arenas).set({ mode: "hardcore" }).where(eq(schema.arenas.id, arena.id));
    await Cs2SeriesOrchestrator.create(series, {
      writeQueue, entryFeeLamports: 1000, onArenaOpened: (_id, runtime) => opened.push(runtime),
    });
    expect(opened.map((runtime) => runtime.mode)).toEqual(["classic", "hardcore"]);
    expect((await arenaRepository.findById(arena.id))?.mode).toBe("hardcore");
    await writeQueue.drain();
  });

  it("persists the CS2 no-correct-answer outcome for round history and rejects markers on unsettled rounds", async () => {
    const at = clockFrom(new Date(Date.now()).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3, scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const ids = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(ids, {}), at(-10));
    await writeQueue.drain();
    const match = (await matchRepository.findBySeriesMatchIndex(series.id, 1))!;
    matchIds.push(match.id);
    const arena = (await arenaRepository.findByMatchId(match.id))!;
    arenaIds.push(arena.id);
    expect(arena.mode).toBe("classic");
    const round = (await predictionRoundRepository.listByArenaId(arena.id))[0]!;
    expect(round).not.toHaveProperty("survivalRuleApplied");
    const saved = await predictionRoundRepository.upsert({
      ...round, status: "settled", correctAnswer: "yes", settledBy: "round_end",
      settledAt: at(0), survivalRuleApplied: "no_correct_answers",
    });
    expect(await predictionRoundRepository.findById(round.id)).toEqual(saved);
    expect((await predictionRoundRepository.listByArenaId(arena.id))[0]).toMatchObject({ survivalRuleApplied: "no_correct_answers" });
    await expect(predictionRoundRepository.upsert({ ...saved, status: "locked" })).rejects.toThrow();
    expect(await predictionRoundRepository.findById(round.id)).toMatchObject({ status: "settled", survivalRuleApplied: "no_correct_answers" });
  });

  it("restores score tracking on retry when its initial lookup fails after cancellation commits", async () => {
    const at = clockFrom(new Date(Date.now()).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3, scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const ids = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(ids, {}), at(-10));
    await writeQueue.drain();
    const match = (await matchRepository.findBySeriesMatchIndex(series.id, 1))!;
    matchIds.push(match.id);
    const arena = (await arenaRepository.findByMatchId(match.id))!;
    arenaIds.push(arena.id);
    const lookup = vi.spyOn(matchRepository, "findBySeriesMatchIndex")
      .mockRejectedValueOnce(new Error("score lookup unavailable"));
    const scoreWrite = vi.spyOn(matchRepository, "updateCs2TeamScores");
    const payout = vi.spyOn(payoutService, "settleArena");
    try {
      const live = snapshot(ids, { hasLiveGame: true });
      await expect(orchestrator.poll(live, at(0))).rejects.toThrow("score lookup unavailable");
      expect(await arenaRepository.findById(arena.id)).toMatchObject({
        status: "cancelled", cancelledReason: "insufficient_players",
      });
      await orchestrator.poll(live, at(1));
      expect(lookup).toHaveBeenCalledTimes(2);
      const scored = snapshot(ids, { hasLiveGame: true, mapScores: [{
        matchIndex: 1, finished: false,
        teams: [{ teamId: ids[0], score: 5 }, { teamId: ids[1], score: 7 }],
      }] });
      await orchestrator.poll(scored, at(2));
      await orchestrator.poll(scored, at(3));
      expect(scoreWrite).toHaveBeenCalledTimes(1);
      expect(await matchRepository.findById(match.id)).toMatchObject({
        teamScores: [{ teamId: ids[0], score: 5 }, { teamId: ids[1], score: 7 }],
      });
      expect(await arenaRepository.findById(arena.id)).toMatchObject({ status: "cancelled" });
      expect(orchestrator.currentBus()).toBeUndefined();
      expect(payout).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      scoreWrite.mockRestore();
      payout.mockRestore();
    }
  });

  it.each([false, true])("tracks insufficient-player map scores without runtime signals, including final scores and the next map (restart: %s)", async (restart) => {
    const at = clockFrom(new Date(Date.now()).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3, scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const ids = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const options = { writeQueue, entryFeeLamports: 1000 };
    let orchestrator = await Cs2SeriesOrchestrator.create(series, options);
    await orchestrator.poll(snapshot(ids, {}), at(-10));
    const first = (await matchRepository.findBySeriesMatchIndex(series.id, 1))!;
    matchIds.push(first.id);
    const firstArena = (await arenaRepository.findByMatchId(first.id))!;
    arenaIds.push(firstArena.id);
    await orchestrator.poll(snapshot(ids, { hasLiveGame: true }), at(0));
    await writeQueue.drain();
    if (restart) orchestrator = await Cs2SeriesOrchestrator.create(series, options);
    expect(orchestrator.currentBus()).toBeUndefined();

    const scores = (index: number, finished: boolean, a: number, b: number) => ({
      matchIndex: index, finished,
      teams: [{ teamId: ids[1], score: b }, { teamId: ids[0], score: a }] as const,
    });
    const scoreWrite = vi.spyOn(matchRepository, "updateCs2TeamScores");
    const payout = vi.spyOn(payoutService, "settleArena");
    try {
      const live = snapshot(ids, { hasLiveGame: true, mapScores: [scores(1, false, 5, 7)] });
      await orchestrator.poll(live, at(2));
      await orchestrator.poll(live, at(3));
      expect(scoreWrite).toHaveBeenCalledTimes(1);
      expect(await matchRepository.findById(first.id)).toMatchObject({
        teamScores: [{ teamId: ids[0], score: 5 }, { teamId: ids[1], score: 7 }],
      });
      // GRID's live game disappears at map end; the auxiliary scores include the final round.
      await orchestrator.poll(snapshot(ids, {
        teams: [0, 1], hasLiveGame: false, mapScores: [scores(1, true, 9, 13)],
      }), at(20));
      expect(await matchRepository.findById(first.id)).toMatchObject({ status: "finished" });
      const second = (await matchRepository.findBySeriesMatchIndex(series.id, 2))!;
      matchIds.push(second.id);
      const secondArena = (await arenaRepository.findByMatchId(second.id))!;
      arenaIds.push(secondArena.id);
      await orchestrator.poll(snapshot(ids, { teams: [0, 1], hasLiveGame: true }), at(22));
      await orchestrator.poll(snapshot(ids, {
        teams: [0, 1], hasLiveGame: true,
        mapScores: [scores(1, true, 9, 13), scores(2, false, 2, 1)],
      }), at(24));
      expect(await matchRepository.findById(first.id)).toMatchObject({
        teamScores: [{ teamId: ids[0], score: 9 }, { teamId: ids[1], score: 13 }],
      });
      expect(await matchRepository.findById(second.id)).toMatchObject({
        teamScores: [{ teamId: ids[0], score: 2 }, { teamId: ids[1], score: 1 }],
      });
      expect(scoreWrite).toHaveBeenCalledTimes(3);
      expect(await arenaRepository.findById(firstArena.id)).toMatchObject({
        status: "cancelled", cancelledReason: "insufficient_players",
      });
      expect(orchestrator.currentBus()).toBeUndefined();
      await writeQueue.drain();
      expect(payout).not.toHaveBeenCalled();
    } finally {
      scoreWrite.mockRestore();
      payout.mockRestore();
    }
  });

  it.each(["between_maps", "overtaken", "complete"] as const)("restores a finished insufficient-player cancelled map (%s)", async (outcome) => {
    const at = clockFrom(new Date(Date.now()).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3, scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const ids = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const options = { writeQueue, entryFeeLamports: 1000 };
    const original = await Cs2SeriesOrchestrator.create(series, options);
    await original.poll(snapshot(ids, {}), at(-10));
    await original.poll(snapshot(ids, { hasLiveGame: true }), at(0));
    await writeQueue.drain();
    const match = (await matchRepository.findBySeriesMatchIndex(series.id, 1))!;
    matchIds.push(match.id);
    const arena = (await arenaRepository.findByMatchId(match.id))!;
    arenaIds.push(arena.id);
    // Map end persisted before the restart, but the following arena was not opened yet.
    await matchRepository.setStatus(match.id, "finished");
    const restored = await Cs2SeriesOrchestrator.create(series, options);
    expect(restored.currentBus()).toBeUndefined();
    const feed = snapshot(ids, {
      teams: outcome === "complete" ? [2, 0] : [1, 0],
      hasLiveGame: outcome === "overtaken", finished: outcome === "complete",
      mapScores: [{ matchIndex: 1, finished: true, teams: [{ teamId: ids[0], score: 13 }, { teamId: ids[1], score: 9 }] }],
    });
    const payout = vi.spyOn(payoutService, "settleArena");
    try {
      if (outcome === "overtaken") {
        const { Cs2SeriesOvertakenError } = await import("../series-orchestrator.js");
        await expect(restored.poll(feed, at(20))).rejects.toBeInstanceOf(Cs2SeriesOvertakenError);
        expect(await matchRepository.listBySeriesId(series.id)).toHaveLength(1);
      } else {
        await restored.poll(feed, at(20));
        if (outcome === "between_maps") {
          const next = (await matchRepository.findBySeriesMatchIndex(series.id, 2))!;
          matchIds.push(next.id);
          const nextArena = (await arenaRepository.findByMatchId(next.id))!;
          arenaIds.push(nextArena.id);
          expect(nextArena.status).toBe("lobby");
        } else {
          expect(await restored.isComplete()).toBe(true);
          expect(await seriesRepository.findById(series.id)).toMatchObject({ status: "decided" });
          expect(await matchRepository.listBySeriesId(series.id)).toHaveLength(1);
        }
      }
      await writeQueue.drain();
      expect(await arenaRepository.findById(arena.id)).toMatchObject({ status: "cancelled", cancelledReason: "insufficient_players" });
      expect(await matchRepository.findById(match.id)).toMatchObject({
        teamScores: [{ teamId: ids[0], score: 13 }, { teamId: ids[1], score: 9 }],
      });
      expect(payout).not.toHaveBeenCalled();
    } finally {
      payout.mockRestore();
    }
  });

  it("opens Arena #1 in lobby, persists Round 1, flips to live on Match Live Detected, then cancels the reactively-opened Arena #2 on a forfeit — Series ends up decided, not invalid", async () => {
    const at = clockFrom(new Date(Date.now()).toISOString());
    const gridSeriesId = `int-test-${randomUUID()}`;
    const series = await seriesRepository.upsertByGridSeriesId(gridSeriesId, { format: 3, scheduledStartTime: new Date(at(0)) });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const openedArenas: { arenaId: string }[] = [];
    const orchestrator = await Cs2SeriesOrchestrator.create(series, {
      writeQueue,
      entryFeeLamports: 1000,
      onArenaOpened: (arenaId) => openedArenas.push({ arenaId }),
    });

    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const matchesForSeries = await matchRepository.listBySeriesId(series.id);
    expect(matchesForSeries).toHaveLength(1);
    const match1Id = matchesForSeries[0]!.id;
    matchIds.push(match1Id);
    const foundArena1 = await arenaRepository.findByMatchId(match1Id);
    expect(foundArena1).toBeDefined();
    const arena1Id = foundArena1!.id;
    arenaIds.push(arena1Id);
    expect(foundArena1?.status).toBe("lobby");
    expect(openedArenas).toEqual([{ arenaId: arena1Id }]);

    await writeQueue.drain();
    const roundsForArena1 = await predictionRoundRepository.listByArenaId(arena1Id);
    expect(roundsForArena1).toHaveLength(1);
    expect(roundsForArena1[0]).toMatchObject({ roundNumber: 1, status: "open" });

    await addPaidPass(arena1Id);
    await addPaidPass(arena1Id);
    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(0));
    const arena1AfterMld = await arenaRepository.findById(arena1Id);
    expect(arena1AfterMld?.status).toBe("live");

    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: false, teams: [1, 0] }), at(20));
    const matchesAfterM1 = await matchRepository.listBySeriesId(series.id);
    expect(matchesAfterM1).toHaveLength(2);
    const match2Id = matchesAfterM1.find((m) => m.id !== match1Id)!.id;
    matchIds.push(match2Id);
    const arena2 = await arenaRepository.findByMatchId(match2Id);
    expect(arena2?.status).toBe("lobby");
    arenaIds.push(arena2!.id);
    expect(openedArenas).toEqual([{ arenaId: arena1Id }, { arenaId: arena2!.id }]);

    // The series-score jump resolves a map that never appeared live; it must hold for 2 polls.
    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: false, teams: [2, 0], finished: true }), at(22));
    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: false, teams: [2, 0], finished: true }), at(22.2));

    const cancelledArena2 = await arenaRepository.findById(arena2!.id);
    expect(cancelledArena2).toMatchObject({ status: "cancelled", cancelledReason: "series_decided" });

    const decidedSeries = await seriesRepository.findById(series.id);
    expect(decidedSeries?.status).toBe("decided");
  });

  it("cancels Arena #1 with reason no_show and marks the Series invalid when Match Live Detected never arrives within 60min", async () => {
    const at = clockFrom(new Date(Date.now() + 3 * 60 * MIN).toISOString());
    const gridSeriesId = `int-test-${randomUUID()}`;
    const series = await seriesRepository.upsertByGridSeriesId(gridSeriesId, { format: 3, scheduledStartTime: new Date(at(0)) });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });

    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = await arenaRepository.findByMatchId(match1.id);
    arenaIds.push(arena1!.id);

    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: false }), at(61));

    const cancelled = await arenaRepository.findById(arena1!.id);
    expect(cancelled).toMatchObject({ status: "cancelled", cancelledReason: "no_show" });

    const invalidSeries = await seriesRepository.findById(series.id);
    expect(invalidSeries?.status).toBe("invalid");
  });

  it("keeps a no-show cancelled arena cancelled when the teams go live on the next poll", async () => {
    const at = clockFrom(new Date(Date.now() + 24 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);

    // The arena cancellation commits, but the series-status write fails.
    const seriesStatusSpy = vi.spyOn(seriesRepository, "setStatus").mockRejectedValueOnce(new Error("db unavailable"));
    try {
      await expect(orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: false }), at(61))).rejects.toThrow("db unavailable");
    } finally {
      seriesStatusSpy.mockRestore();
    }
    expect(await arenaRepository.findById(arena1.id)).toMatchObject({ status: "cancelled", cancelledReason: "no_show" });

    // Retry the cancellation before processing the live feed.
    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(61.2));
    expect((await arenaRepository.findById(arena1.id))?.status).toBe("cancelled");
    expect((await matchRepository.findById(match1.id))?.status).toBe("scheduled");

    expect((await seriesRepository.findById(series.id))?.status).toBe("invalid");
  });

  it("is complete only once the series is terminal and none of its arenas is open", async () => {
    const at = clockFrom(new Date(Date.now() + 48 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    expect(await orchestrator.isComplete()).toBe(false);

    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);
    expect(orchestrator.openedArenaIds()).toEqual([arena1.id]);
    expect(await orchestrator.isComplete()).toBe(false);

    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: false }), at(61));
    expect(await orchestrator.isComplete()).toBe(true);
    await writeQueue.drain();
  });

  async function openArenaOne(startInHours: number, options: { live?: boolean } = {}) {
    const at = clockFrom(new Date(Date.now() + startInHours * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);
    // These skip tests exercise historical empty live arenas, which new entry rules no longer start.
    if (options.live === true) await arenaRepository.setLiveIfOpen(arena1.id);
    await db.update(schema.series).set({ skipRequested: true }).where(eq(schema.series.id, series.id));
    return { series, orchestrator, writeQueue, arena1, matchTeamIds, at };
  }

  async function addPaidPass(arenaId: string) {
    const suffix = randomUUID();
    const user = await userRepository.upsertByWallet(`int-test-wallet-${suffix}`, `skip-payer-${suffix}`);
    userIds.push(user.id);
    await entryPassRepository.create({
      arenaId,
      userId: user.id,
      walletAddress: user.walletAddress,
      amountLamports: 1000,
      txSignature: `int-test-tx-${randomUUID()}`,
    });
    return user;
  }

  it.each([0, 1, 2])("starts only with at least two paid entries (paid: %s)", async (paid) => {
    const at = clockFrom(new Date(Date.now() + 80 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3, scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const teams = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const broadcast = vi.fn();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, {
      writeQueue, entryFeeLamports: 1000, broadcaster: { broadcast, sendToUser: vi.fn() },
    });
    await orchestrator.poll(snapshot(teams, {}), at(-10));
    const match = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match.id);
    const arena = (await arenaRepository.findByMatchId(match.id))!;
    arenaIds.push(arena.id);
    for (let i = 0; i < paid; i++) await addPaidPass(arena.id);

    await orchestrator.poll(snapshot(teams, { hasLiveGame: true }), at(0));
    expect(await arenaRepository.findById(arena.id)).toMatchObject(paid < 2
      ? { status: "cancelled", cancelledReason: "insufficient_players" }
      : { status: "live" });
    expect((await matchRepository.findById(match.id))?.status).toBe("live");
    if (paid < 2) {
      expect(orchestrator.currentBus()).toBeUndefined();
      expect(broadcast).toHaveBeenCalledWith(arena.id, { type: "arena.cancelled", reason: "insufficient_players" });
      // Restoring a cancelled player arena must still observe the real map's end and open map 2.
      const restored = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
      await restored.poll(snapshot(teams, { hasLiveGame: true }), at(1));
      expect(await matchRepository.listBySeriesId(series.id)).toHaveLength(1);
      await restored.poll(snapshot(teams, { teams: [1, 0] }), at(20));
      const next = (await matchRepository.listBySeriesId(series.id))[1]!;
      matchIds.push(next.id);
      const nextArena = (await arenaRepository.findByMatchId(next.id))!;
      arenaIds.push(nextArena.id);
      expect(nextArena.status).toBe("lobby");
      expect((await arenaRepository.findById(arena.id))?.status).toBe("cancelled");
    }
    await writeQueue.drain();
  });

  it("waits for an accepted entry before counting players and retries a post-cancellation write", async () => {
    const at = clockFrom(new Date(Date.now() + 84 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3, scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const teams = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(teams, {}), at(-10));
    const match = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match.id);
    const arena = (await arenaRepository.findByMatchId(match.id))!;
    arenaIds.push(arena.id);
    const finishSubmit = beginEntrySubmission(arena.id)!;
    const setStatus = vi.spyOn(matchRepository, "setStatus").mockRejectedValueOnce(new Error("db unavailable"));
    try {
      const starting = orchestrator.poll(snapshot(teams, { hasLiveGame: true }), at(0));
      const failed = expect(starting).rejects.toThrow("db unavailable");
      expect((await arenaRepository.findById(arena.id))?.status).toBe("lobby");
      await addPaidPass(arena.id);
      finishSubmit();
      await failed;
      expect(await arenaRepository.findById(arena.id)).toMatchObject({ status: "cancelled", cancelledReason: "insufficient_players" });
      await orchestrator.poll(snapshot(teams, { hasLiveGame: true }), at(1));
      expect((await matchRepository.findById(match.id))?.status).toBe("live");
      expect(orchestrator.currentBus()).toBeUndefined();
    } finally {
      finishSubmit();
      setStatus.mockRestore();
      await writeQueue.drain();
    }
  });

  it.each([
    { humans: 0, policy: { mode: "all_nonempty", count: 2 } as const, expected: 0 },
    { humans: 1, policy: { mode: "off" } as const, expected: 0 },
    { humans: 2, policy: { mode: "off" } as const, expected: 0 },
    { humans: 1, policy: { mode: "solo_fallback" } as const, expected: 1 },
    { humans: 2, policy: { mode: "solo_fallback" } as const, expected: 0 },
    { humans: 1, policy: { mode: "all_nonempty", count: 2 } as const, expected: 2 },
    { humans: 2, policy: { mode: "all_nonempty", count: 2 } as const, expected: 2 },
    { humans: 2, policy: { mode: "all_nonempty", count: 2 } as const, expected: 0, lockDuringFunding: true },
    { humans: 2, policy: { mode: "all_nonempty", count: 1 } as const, expected: 1, finalizeAfterLock: true },
  ])("applies the automatic entry setting ($humans humans, $policy.mode, late lock $lockDuringFunding, late finality $finalizeAfterLock)", async ({ humans, policy, expected, lockDuringFunding, finalizeAfterLock }) => {
    const at = clockFrom(new Date(Date.now() + 95 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3, scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const teams = await synchronizeTestTeams(series.id);
    const writeQueue = new WriteQueue();
    const opponents: string[] = [];
    let finishFunding: () => void = () => undefined;
    const fundingGate = new Promise<void>((resolve) => { finishFunding = resolve; });
    let markSubmitted: () => void = () => undefined;
    const submitted = new Promise<void>((resolve) => { markSubmitted = resolve; });
    const fill = vi.fn(async ({ id }: { id: string }, count: number, _humanWallets: readonly string[], canFund: () => boolean) => {
      if (lockDuringFunding) await fundingGate;
      if (!canFund()) return;
      for (let i = 0; i < count; i++) {
        const walletAddress = `opponent-test-${randomUUID()}`;
        const opponent = await userRepository.upsertByWallet(walletAddress, walletAddress);
        opponents.push(opponent.id);
        userIds.push(opponent.id);
        const signature = `int-test-tx-${randomUUID()}`;
        await db.insert(schema.cs2OpponentEntries).values({
          arenaId: id, userId: opponent.id, walletAddress, signature, entryFeeLamports: 1000,
          txFeeLamports: finalizeAfterLock ? null : 1,
        });
        if (finalizeAfterLock) {
          markSubmitted();
          await fundingGate;
          await db.update(schema.cs2OpponentEntries).set({ txFeeLamports: 1 })
            .where(eq(schema.cs2OpponentEntries.signature, signature));
        }
        await entryPassRepository.create({
          arenaId: id, userId: opponent.id, walletAddress, amountLamports: 1000, txSignature: signature,
        });
      }
    });
    let runtime: Cs2ArenaRuntime | undefined;
    const orchestrator = await Cs2SeriesOrchestrator.create(series, {
      writeQueue, entryFeeLamports: 1000, opponentEntry: { fill },
      onArenaOpened: (_arenaId, current) => { runtime = current; },
    });
    const { settingsRepository } = await import("../../db/repositories/settings.repository.js");
    const readPolicy = vi.spyOn(settingsRepository, "getCs2AutoplayerPolicy").mockResolvedValue(policy);
    try {
      await orchestrator.poll(snapshot(teams, {}), at(-10));
      const match = (await matchRepository.listBySeriesId(series.id))[0]!;
      matchIds.push(match.id);
      const arena = (await arenaRepository.findByMatchId(match.id))!;
      arenaIds.push(arena.id);
      for (let i = 0; i < humans; i++) await addPaidPass(arena.id);
      await orchestrator.poll(snapshot(teams, { hasLiveGame: true }), at(0));
      let lockedRoundId: string | undefined;
      if (lockDuringFunding || finalizeAfterLock) {
        if (finalizeAfterLock) await submitted;
        expect((await arenaRepository.findById(arena.id))?.status).toBe("lobby");
        orchestrator.currentBus()?.publish({ kind: "cs2_round_lock", roundNumber: 1, timestamp: at(0) });
        expect(runtime?.currentRound).toMatchObject({ roundNumber: 1, status: "locked" });
        lockedRoundId = runtime?.currentRound?.id;
        await orchestrator.poll(snapshot(teams, { hasLiveGame: true }), at(0));
        finishFunding();
      }
      if (expected > 0 || lockDuringFunding) {
        await orchestrator.waitForKickoff();
        await orchestrator.poll(snapshot(teams, { hasLiveGame: true }), at(0));
      }

      const paidSeats = humans + expected;
      expect(fill).toHaveBeenCalledTimes(Number(expected > 0 || Boolean(lockDuringFunding)));
      expect((await arenaRepository.findById(arena.id))?.status).toBe(paidSeats < 2 ? "cancelled" : "live");
      for (const userId of opponents) expect(runtime?.statusFor(userId)).toBe("active");
      if (finalizeAfterLock && lockedRoundId !== undefined) {
        for (const userId of opponents) {
          expect(runtime?.submitAnswer(userId, lockedRoundId, "yes")).toEqual({ ok: false, reason: "round_locked" });
        }
      }
      expect(await entryPassRepository.listByArenaId(arena.id)).toHaveLength(paidSeats);
    } finally {
      finishFunding();
      await orchestrator.waitForKickoff();
      readPolicy.mockRestore();
      orchestrator.stopOpponents();
      await writeQueue.drain();
    }
  });

  it("finishes a persisted cancellation after restart even if sufficient entries have appeared", async () => {
    const { series, orchestrator, writeQueue, arena1, matchTeamIds, at } = await openArenaOne(98);
    await addPaidPass(arena1.id);
    const cancel = vi.spyOn(arenaRepository, "cancelIfLobby").mockRejectedValueOnce(new Error("db unavailable"));
    try {
      await expect(orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(0))).rejects.toThrow("db unavailable");
      expect(await arenaRepository.getCancellationIntent(arena1.id)).toBe("insufficient_players");
      await addPaidPass(arena1.id);
      expect(await arenaRepository.setLiveIfOpen(arena1.id)).toBeUndefined();
      await writeQueue.drain();
      const restored = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
      expect(restored.currentBus()).toBeUndefined();
      expect(await arenaRepository.findById(arena1.id)).toMatchObject({ status: "cancelled", cancelledReason: "insufficient_players" });
      expect(await arenaRepository.getCancellationIntent(arena1.id)).toBeUndefined();
    } finally {
      cancel.mockRestore();
      await writeQueue.drain();
    }
  });

  it("reserves one wallet across competing lobbies and reuses it after the first arena ends", async () => {
    const { autoplayerRepository } = await import("../../db/repositories/autoplayer.repository.js");
    const first = await openArenaOne(96);
    const second = await openArenaOne(97);
    const walletAddress = `reservation-test-${randomUUID()}`;
    try {
      await autoplayerRepository.create({ walletAddress, sealedSeed: "test" });
      await autoplayerRepository.setEnabled(walletAddress, true);
      const reservations = await Promise.all([first, second].map(({ arena1 }) =>
        autoplayerRepository.reserve(arena1.id, [walletAddress], 1)));
      expect(reservations.flat()).toEqual([walletAddress]);
      const winner = reservations[0]?.length === 1 ? first : second;
      const other = winner === first ? second : first;
      expect(await autoplayerRepository.reserve(winner.arena1.id, [walletAddress], 1)).toEqual([walletAddress]);
      await arenaRepository.cancelIfLobby(winner.arena1.id, "operator_skip");
      expect(await autoplayerRepository.reserve(other.arena1.id, [walletAddress], 1)).toEqual([walletAddress]);
    } finally {
      await db.delete(schema.cs2Autoplayers).where(eq(schema.cs2Autoplayers.walletAddress, walletAddress));
      await Promise.all([first.writeQueue.drain(), second.writeQueue.drain()]);
    }
  });

  it("starts when an already accepted submission supplies the second paid entry", async () => {
    const { series, orchestrator, writeQueue, arena1, matchTeamIds, at } = await openArenaOne(87);
    const match = (await matchRepository.listBySeriesId(series.id))[0]!;
    await addPaidPass(arena1.id);
    const finishSubmit = beginEntrySubmission(arena1.id)!;
    const starting = orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(0));
    try {
      expect((await arenaRepository.findById(arena1.id))?.status).toBe("lobby");
      await addPaidPass(arena1.id);
    } finally {
      finishSubmit();
    }
    await starting;
    expect((await arenaRepository.findById(arena1.id))?.status).toBe("live");
    expect((await matchRepository.findById(match.id))?.status).toBe("live");
    await writeQueue.drain();
  });

  it("operator skip cancels an empty lobby arena and skips the series", async () => {
    const { series, orchestrator, writeQueue, arena1 } = await openArenaOne(51);
    expect(await orchestrator.skip()).toBe("skipped");
    expect(await arenaRepository.findById(arena1.id)).toMatchObject({ status: "cancelled", cancelledReason: "operator_skip" });
    expect(await seriesRepository.findById(series.id)).toMatchObject({ status: "skipped", skipRequested: false });
    expect(orchestrator.currentBus()).toBeUndefined();
    await writeQueue.drain();
  });

  it("operator skip cancels an empty live arena and detaches it from the game", async () => {
    const { series, orchestrator, writeQueue, arena1 } = await openArenaOne(54, { live: true });
    expect((await arenaRepository.findById(arena1.id))?.status).toBe("live");
    expect(await orchestrator.skip()).toBe("skipped");
    expect(await arenaRepository.findById(arena1.id)).toMatchObject({ status: "cancelled", cancelledReason: "operator_skip" });
    expect(await seriesRepository.findById(series.id)).toMatchObject({ status: "skipped", skipRequested: false });
    expect(orchestrator.currentBus()).toBeUndefined();
    expect(await orchestrator.isComplete()).toBe(true);
    await writeQueue.drain();
  });

  it.each([false, true])("operator skip is refused when the open arena has a paid entry (live: %s)", async (live) => {
    const { series, orchestrator, writeQueue, arena1 } = await openArenaOne(live ? 60 : 57, { live });
    await addPaidPass(arena1.id);
    expect(await orchestrator.skip()).toBe("refused");
    expect((await arenaRepository.findById(arena1.id))?.status).toBe(live ? "live" : "lobby");
    expect(await seriesRepository.findById(series.id)).toMatchObject({ status: "active", skipRequested: false });
    expect(orchestrator.currentBus()).toBeDefined();
    await writeQueue.drain();
  });

  it("operator skip between maps skips the series and changes no arena", async () => {
    const at = clockFrom(new Date(Date.now() + 63 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    await synchronizeTestTeams(series.id);
    const orchestrator = await Cs2SeriesOrchestrator.create(series, {
      writeQueue: new WriteQueue(),
      entryFeeLamports: 1000,
      startAfterMap1: true,
    });
    expect(await orchestrator.skip()).toBe("skipped");
    expect((await seriesRepository.findById(series.id))?.status).toBe("skipped");
    expect(await matchRepository.listBySeriesId(series.id)).toEqual([]);
  });

  it("operator skip is refused for a restored live arena that still holds paid entries but has no runtime", async () => {
    const seeded = await seedLiveArenaAtCrash(69, [{ status: "eliminated", paid: true }]);
    const settleSpy = vi.spyOn(payoutService, "settleArena");
    try {
      const restored = await Cs2SeriesOrchestrator.create(seeded.series, { writeQueue: new WriteQueue(), entryFeeLamports: 1000 });
      expect((await arenaRepository.findById(seeded.arena.id))?.status).toBe("live");
      await db.update(schema.series).set({ skipRequested: true }).where(eq(schema.series.id, seeded.series.id));

      expect(await restored.skip()).toBe("refused");
      expect((await arenaRepository.findById(seeded.arena.id))?.status).toBe("live");
      expect(await seriesRepository.findById(seeded.series.id)).toMatchObject({ status: "active", skipRequested: false });
    } finally {
      settleSpy.mockRestore();
    }
  });

  it("operator skip leaves a series the last poll already ended as it is", async () => {
    const { series, orchestrator, writeQueue } = await openArenaOne(72);
    await seriesRepository.setStatus(series.id, "decided");
    expect(await orchestrator.skip()).toBe("skipped");
    expect(await seriesRepository.findById(series.id)).toMatchObject({ status: "decided", skipRequested: false });
    await writeQueue.drain();
  });

  it("cancelLiveIfEmpty leaves a live arena live once a paid entry exists", async () => {
    const { orchestrator, writeQueue, arena1 } = await openArenaOne(66, { live: true });
    await addPaidPass(arena1.id);
    expect(await arenaRepository.cancelLiveIfEmpty(arena1.id, "operator_skip")).toBeUndefined();
    expect((await arenaRepository.findById(arena1.id))?.status).toBe("live");
    expect(orchestrator.currentBus()).toBeDefined();
    await writeQueue.drain();
  });

  it("finishes a live arena on match end and settles its payout", async () => {
    const at = clockFrom(new Date(Date.now() + 27 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const [competition] = await db.insert(schema.cs2Competitions)
      .values({ gridTournamentId: `int-test-${randomUUID()}`, name: "Int Test Cup" })
      .returning();
    competitionIds.push(competition!.id);
    await db.update(schema.series).set({ competitionId: competition!.id }).where(eq(schema.series.id, series.id));
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    let runtime: Cs2ArenaRuntime | undefined;
    const onArenaFinished = vi.fn();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, {
      writeQueue,
      entryFeeLamports: 1000,
      onArenaOpened: (_arenaId, opened) => {
        runtime = opened;
      },
      onArenaFinished,
    });
    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);
    const players = [await addPaidPass(arena1.id), await addPaidPass(arena1.id)];
    for (const player of players) runtime!.join(player.id, player.username, at(-9));
    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(1));

    const settleSpy = vi.spyOn(payoutService, "settleArena");
    try {
      orchestrator.currentBus()!.publish({ kind: "cs2_match_end", timestamp: at(40) });
      await writeQueue.drain();
      expect((await arenaRepository.findById(arena1.id))?.status).toBe("finished");
      const winnerIds = players.map((player) => player.id).sort();
      expect([...settleSpy.mock.calls[0]![1]].sort()).toEqual(winnerIds);
      // After the payout, so the triggered recompute sees this arena's payout rows.
      expect(onArenaFinished).toHaveBeenCalledOnce();
      expect(onArenaFinished.mock.invocationCallOrder[0]!).toBeGreaterThan(settleSpy.mock.invocationCallOrder[0]!);
      expect((await arenaPlayerRepository.list(arena1.id)).map((player) => [player.userId, player.status]).sort())
        .toEqual(winnerIds.map((id) => [id, "winner"]));
      const results = await db.select().from(schema.arenaResults).where(eq(schema.arenaResults.arenaId, arena1.id));
      expect(results.map((row) => [row.userId, row.competitionId, row.won, row.playersCount]).sort())
        .toEqual(winnerIds.map((id) => [id, competition!.id, true, 2]));
    } finally {
      settleSpy.mockRestore();
    }
  });

  it("never finishes or pays a cancelled arena whose runtime still gets a match end", async () => {
    const at = clockFrom(new Date(Date.now() + 30 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);
    // Captured before the cancel: the runtime stays subscribed to it.
    const arena1Bus = orchestrator.currentBus()!;

    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: false }), at(61));
    expect((await arenaRepository.findById(arena1.id))?.status).toBe("cancelled");

    const settleSpy = vi.spyOn(payoutService, "settleArena");
    try {
      arena1Bus.publish({ kind: "cs2_match_end", timestamp: at(100) });
      await writeQueue.drain();
      expect((await arenaRepository.findById(arena1.id))?.status).toBe("cancelled");
      await expect(settleSpy.mock.results[0]?.value).resolves.toBe(false);
    } finally {
      settleSpy.mockRestore();
    }
  });

  it("stops feeding a no-show-cancelled arena when its game starts late", async () => {
    const at = clockFrom(new Date(Date.now() + 33 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);

    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: false }), at(61));
    expect((await arenaRepository.findById(arena1.id))?.status).toBe("cancelled");
    expect(orchestrator.currentBus()).toBeUndefined();

    // The late game, delivered the way Cs2LivePoller does: tracker signals go to currentBus().
    const game = (a: number, b: number): Cs2GameSnapshot => ({
      teams: [
        { teamId: matchTeamIds[0], name: "Team A", score: a, deaths: 0, weaponKills: [], players: [] },
        { teamId: matchTeamIds[1], name: "Team B", score: b, deaths: 0, weaponKills: [], players: [] },
      ],
      clock: { ticking: true, currentSeconds: 20 },
    });
    const deliver = (signal: MatchSignal) => orchestrator.currentBus()?.publish(signal);
    const settleSpy = vi.spyOn(payoutService, "settleArena");
    try {
      await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(70));
      deliver({ kind: "cs2_round_lock", roundNumber: 1, timestamp: at(71) });
      deliver({ kind: "cs2_round_end", roundNumber: 1, snapshot: game(1, 0), timestamp: at(72) });
      deliver({ kind: "cs2_match_end", timestamp: at(120) });
      await writeQueue.drain();

      const rounds = await predictionRoundRepository.listByArenaId(arena1.id);
      expect(rounds.map((round) => round.roundNumber)).toEqual([1]);
      expect((await arenaRepository.findById(arena1.id))?.status).toBe("cancelled");
      expect(settleSpy).not.toHaveBeenCalled();
    } finally {
      settleSpy.mockRestore();
    }
  });

  // A live arena 1 as a crash leaves it: round 1 settled, round 2 locked, the given players joined.
  async function seedLiveArenaAtCrash(startInHours: number, players: { status: "active" | "eliminated"; paid?: boolean }[]) {
    const at = clockFrom(new Date(Date.now() + startInHours * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    let runtime: Cs2ArenaRuntime | undefined;
    const first = await Cs2SeriesOrchestrator.create(series, {
      writeQueue,
      entryFeeLamports: 1000,
      onArenaOpened: (_arenaId, opened) => {
        runtime = opened;
      },
    });
    await first.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena.id);

    const users = [];
    for (const [i, player] of players.entries()) {
      const suffix = randomUUID();
      const user = await userRepository.upsertByWallet(`int-test-wallet-${suffix}`, `crash-player-${i}-${suffix}`);
      userIds.push(user.id);
      runtime!.join(user.id, user.username, at(-9));
      users.push({ ...user, ...player });
    }
    // Seed a historical live state directly: recovery must handle old arenas below the new minimum.
    await arenaRepository.setLiveIfOpen(arena.id);
    await matchRepository.setStatus(match1.id, "live");
    runtime!.onMatchLiveDetected(at(1));
    await writeQueue.drain();
    expect((await arenaRepository.findById(arena.id))?.status).toBe("live");

    for (const user of users) {
      if (user.status === "eliminated") await arenaPlayerRepository.setStatus(arena.id, user.id, "eliminated");
      if (user.paid === true) {
        await entryPassRepository.create({
          arenaId: arena.id,
          userId: user.id,
          walletAddress: user.walletAddress,
          amountLamports: 1000,
          txSignature: `int-test-tx-${randomUUID()}`,
        });
      }
    }
    const round1 = (await predictionRoundRepository.listByArenaId(arena.id))[0]!;
    const settledRound1 = await predictionRoundRepository.upsert({ ...round1, status: "settled", settledAt: at(5) });
    const lockedRound2 = await predictionRoundRepository.upsert({
      ...round1,
      id: randomUUID(),
      roundNumber: 2,
      status: "locked",
      lockedAt: at(6),
    });

    return { at, series, matchTeamIds, match1, arena, users, settledRound1, lockedRound2 };
  }

  it("crash-closes a live arena on restore: voids unsettled rounds and pays the active players", async () => {
    const seeded = await seedLiveArenaAtCrash(36, [{ status: "active" }, { status: "active" }, { status: "eliminated" }]);
    const settleSpy = vi.spyOn(payoutService, "settleArena");
    try {
      await Cs2SeriesOrchestrator.create(seeded.series, { writeQueue: new WriteQueue(), entryFeeLamports: 1000 });

      const rounds = await predictionRoundRepository.listByArenaId(seeded.arena.id);
      expect(rounds.find((round) => round.id === seeded.lockedRound2.id)?.status).toBe("voided");
      expect(rounds.find((round) => round.id === seeded.settledRound1.id)).toEqual(seeded.settledRound1);

      const statuses = Object.fromEntries(
        (await arenaPlayerRepository.list(seeded.arena.id)).map((player) => [player.userId, player.status]),
      );
      expect(statuses).toEqual({
        [seeded.users[0]!.id]: "winner",
        [seeded.users[1]!.id]: "winner",
        [seeded.users[2]!.id]: "eliminated",
      });
      expect((await arenaRepository.findById(seeded.arena.id))?.status).toBe("finished");
      expect(settleSpy).toHaveBeenCalledTimes(1);
      expect(settleSpy.mock.calls[0]![0]).toBe(seeded.arena.id);
      expect([...settleSpy.mock.calls[0]![1]].sort()).toEqual([seeded.users[0]!.id, seeded.users[1]!.id].sort());
      // Its scores lived only in the crashed process, so it gets no leaderboard results.
      expect(await db.select().from(schema.arenaResults).where(eq(schema.arenaResults.arenaId, seeded.arena.id))).toEqual([]);
    } finally {
      settleSpy.mockRestore();
    }
  });

  it("continues the series after a crash close: map 1's end opens arena 2 and finishes match 1", async () => {
    const seeded = await seedLiveArenaAtCrash(39, [{ status: "active" }]);
    const settleSpy = vi.spyOn(payoutService, "settleArena");
    try {
      const writeQueue = new WriteQueue();
      const restored = await Cs2SeriesOrchestrator.create(seeded.series, { writeQueue, entryFeeLamports: 1000 });
      await restored.poll(snapshot(seeded.matchTeamIds, { hasLiveGame: true }), seeded.at(20));
      expect(await matchRepository.listBySeriesId(seeded.series.id)).toHaveLength(1);

      await restored.poll(snapshot(seeded.matchTeamIds, { teams: [1, 0] }), seeded.at(40));
      const match2 = (await matchRepository.listBySeriesId(seeded.series.id)).find((m) => m.id !== seeded.match1.id)!;
      matchIds.push(match2.id);
      const arena2 = (await arenaRepository.findByMatchId(match2.id))!;
      arenaIds.push(arena2.id);

      expect(arena2.status).toBe("lobby");
      expect((await matchRepository.findById(seeded.match1.id))?.status).toBe("finished");
      expect((await seriesRepository.findById(seeded.series.id))?.status).toBe("active");
      await writeQueue.drain();
    } finally {
      settleSpy.mockRestore();
    }
  });

  it("refuses to follow the next map as the crash-closed one when it is already live at the first poll", async () => {
    const seeded = await seedLiveArenaAtCrash(45, [{ status: "active" }]);
    const settleSpy = vi.spyOn(payoutService, "settleArena");
    try {
      const restored = await Cs2SeriesOrchestrator.create(seeded.series, { writeQueue: new WriteQueue(), entryFeeLamports: 1000 });

      await expect(
        restored.poll(snapshot(seeded.matchTeamIds, { teams: [1, 0], hasLiveGame: true }), seeded.at(50)),
      ).rejects.toThrow("already live");
      await expect(
        restored.poll(snapshot(seeded.matchTeamIds, { teams: [1, 0], hasLiveGame: true }), seeded.at(51)),
      ).rejects.toThrow("already live");
      expect(await matchRepository.listBySeriesId(seeded.series.id)).toHaveLength(1);
    } finally {
      settleSpy.mockRestore();
    }
  });

  it("leaves a live arena live on restore when it has paid entries but no active player", async () => {
    const seeded = await seedLiveArenaAtCrash(42, [{ status: "eliminated", paid: true }]);
    const settleSpy = vi.spyOn(payoutService, "settleArena");
    try {
      await Cs2SeriesOrchestrator.create(seeded.series, { writeQueue: new WriteQueue(), entryFeeLamports: 1000 });

      expect((await arenaRepository.findById(seeded.arena.id))?.status).toBe("live");
      expect(settleSpy).not.toHaveBeenCalled();
    } finally {
      settleSpy.mockRestore();
    }
  });

  it("restores the same lobby arena, round, roster, and answer without creating a duplicate match", async () => {
    const at = clockFrom(new Date(Date.now() + 6 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    let firstRuntime: Cs2ArenaRuntime | undefined;
    const first = await Cs2SeriesOrchestrator.create(series, {
      writeQueue,
      entryFeeLamports: 1000,
      onArenaOpened: (_arenaId, runtime) => {
        firstRuntime = runtime;
      },
    });
    await first.poll(snapshot(matchTeamIds, {}), at(-10));

    const match = (await matchRepository.listBySeriesId(series.id))[0]!;
    const arena = (await arenaRepository.findByMatchId(match.id))!;
    matchIds.push(match.id);
    arenaIds.push(arena.id);

    const suffix = randomUUID();
    const user = await userRepository.upsertByWallet(`int-test-wallet-${suffix}`, `restart-player-${suffix}`);
    userIds.push(user.id);
    firstRuntime!.join(user.id, user.username, at(-9));
    const originalRound = firstRuntime!.currentRound!;
    expect(firstRuntime!.submitAnswer(user.id, originalRound.id, "yes").ok).toBe(true);
    await writeQueue.drain();

    let restoredRuntime: Cs2ArenaRuntime | undefined;
    let restoredArenaId: string | undefined;
    await Cs2SeriesOrchestrator.create(series, {
      writeQueue,
      entryFeeLamports: 1000,
      onArenaOpened: (arenaId, runtime) => {
        restoredArenaId = arenaId;
        restoredRuntime = runtime;
      },
    });

    expect(restoredArenaId).toBe(arena.id);
    expect(restoredRuntime!.currentRound?.id).toBe(originalRound.id);
    expect(restoredRuntime!.statusFor(user.id)).toBe("active");
    expect(restoredRuntime!.answerFor(user.id, originalRound.id)).toBe("yes");
    expect(await matchRepository.listBySeriesId(series.id)).toHaveLength(1);
  });

  it("persists map names from a poll's snapshot onto the Series", async () => {
    const at = clockFrom(new Date(Date.now() + 9 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });

    await orchestrator.poll(snapshot(matchTeamIds, { mapNames: ["mirage"] }), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);
    expect((await seriesRepository.findById(series.id))).toBeDefined();
    const [afterFirstPoll] = await db.select({ mapNames: schema.series.mapNames }).from(schema.series).where(eq(schema.series.id, series.id));
    expect(afterFirstPoll?.mapNames).toEqual(["mirage"]);

    await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true, mapNames: ["mirage", "inferno"] }), at(0));
    const [afterSecondPoll] = await db.select({ mapNames: schema.series.mapNames }).from(schema.series).where(eq(schema.series.id, series.id));
    expect(afterSecondPoll?.mapNames).toEqual(["mirage", "inferno"]);
  });

  it("persists the series score from each poll's snapshot", async () => {
    const at = clockFrom(new Date(Date.now() + 10 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue: new WriteQueue(), entryFeeLamports: 1000 });
    const readScores = async () => (await db
      .select({ score: schema.cs2SeriesParticipants.score })
      .from(schema.cs2SeriesParticipants)
      .where(eq(schema.cs2SeriesParticipants.seriesId, series.id))
      .orderBy(asc(schema.cs2SeriesParticipants.displayOrder))).map((row) => row.score);

    // Before the lobby opens, so the poll writes the score without opening an arena.
    await orchestrator.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(-30));
    expect(await readScores()).toEqual([1, 0]);

    await orchestrator.poll(snapshot(matchTeamIds, { teams: [1, 1] }), at(-25));
    expect(await readScores()).toEqual([1, 1]);
  });

  it("pushes every series follower when an arena opens, addressed to the arena that just opened — and sends nothing when there are no followers", async () => {
    const at = clockFrom(new Date(Date.now() + 12 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const suffix = randomUUID();
    const follower = await userRepository.upsertByWallet(`int-test-wallet-${suffix}`, `follower-${suffix}`);
    userIds.push(follower.id);
    await cs2SeriesFollowRepository.follow(follower.id, series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });

    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);

    await vi.waitFor(() => expect(pushMocks.sendPushToUser).toHaveBeenCalledTimes(1));
    expect(pushMocks.sendPushToUser).toHaveBeenCalledWith(
      follower.id,
      expect.objectContaining({ url: `/cs2/arena/${arena1.id}` }),
    );
  });

  it("does not reopen an arena when a poll retries after a later action failed", async () => {
    const at = clockFrom(new Date(Date.now() + 18 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const suffix = randomUUID();
    const follower = await userRepository.upsertByWallet(`int-test-wallet-${suffix}`, `follower-${suffix}`);
    userIds.push(follower.id);
    await cs2SeriesFollowRepository.follow(follower.id, series.id);

    const writeQueue = new WriteQueue();
    const openedArenas: { arenaId: string }[] = [];
    const orchestrator = await Cs2SeriesOrchestrator.create(series, {
      writeQueue,
      entryFeeLamports: 1000,
      onArenaOpened: (arenaId) => openedArenas.push({ arenaId }),
    });

    // A mid-game first poll opens an empty arena; minimum-player cancellation fails once.
    const setStatusSpy = vi.spyOn(arenaRepository, "cancelIfLobby").mockRejectedValueOnce(new Error("db unavailable"));
    try {
      await expect(orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(5))).rejects.toThrow("db unavailable");
      await orchestrator.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(5.2));
    } finally {
      setStatusSpy.mockRestore();
    }

    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);
    expect(arena1).toMatchObject({ status: "cancelled", cancelledReason: "insufficient_players" });
    expect(openedArenas).toEqual([{ arenaId: arena1.id }]);

    await writeQueue.drain();
    const rounds = await predictionRoundRepository.listByArenaId(arena1.id);
    expect(rounds.filter((round) => round.roundNumber === 1)).toHaveLength(1);

    await vi.waitFor(() => expect(pushMocks.sendPushToUser).toHaveBeenCalledTimes(1));
  });

  it("does not block or fail arena opening when the push send throws", async () => {
    const at = clockFrom(new Date(Date.now() + 15 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const suffix = randomUUID();
    const follower = await userRepository.upsertByWallet(`int-test-wallet-${suffix}`, `follower-${suffix}`);
    userIds.push(follower.id);
    await cs2SeriesFollowRepository.follow(follower.id, series.id);
    pushMocks.sendPushToUser.mockRejectedValue(new Error("push provider unreachable"));

    const writeQueue = new WriteQueue();
    const openedArenas: { arenaId: string }[] = [];
    const orchestrator = await Cs2SeriesOrchestrator.create(series, {
      writeQueue,
      entryFeeLamports: 1000,
      onArenaOpened: (arenaId) => openedArenas.push({ arenaId }),
    });

    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));

    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = await arenaRepository.findByMatchId(match1.id);
    expect(arena1).toBeDefined();
    arenaIds.push(arena1!.id);
    expect(arena1?.status).toBe("lobby");
    expect(openedArenas).toEqual([{ arenaId: arena1!.id }]);
  });

  it("cancels a forfeited, never-live map as forfeit and runs the next map in a fresh arena", async () => {
    const at = clockFrom(new Date(Date.now() + 21 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);

    await orchestrator.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(15));
    expect((await arenaRepository.findById(arena1.id))?.status).toBe("lobby");
    await orchestrator.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(15.2));

    expect(await arenaRepository.findById(arena1.id)).toMatchObject({ status: "cancelled", cancelledReason: "forfeit" });

    const match2 = (await matchRepository.listBySeriesId(series.id)).find((m) => m.id !== match1.id)!;
    matchIds.push(match2.id);
    const arena2 = (await arenaRepository.findByMatchId(match2.id))!;
    arenaIds.push(arena2.id);
    expect(arena2.status).toBe("lobby");
    // Arena 1 is detached, so the current bus can only be arena 2's.
    expect(orchestrator.currentBus()).toBeDefined();

    await addPaidPass(arena2.id);
    await addPaidPass(arena2.id);
    await orchestrator.poll(snapshot(matchTeamIds, { teams: [1, 0], hasLiveGame: true }), at(20));
    expect((await arenaRepository.findById(arena2.id))?.status).toBe("live");
    expect((await arenaRepository.findById(arena1.id))?.status).toBe("cancelled");
    expect((await seriesRepository.findById(series.id))?.status).toBe("active");
    await writeQueue.drain();
  });

  it("still opens the next arena when a forfeit cancel fails once", async () => {
    const at = clockFrom(new Date(Date.now() + 27 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const orchestrator = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await orchestrator.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);

    const cancelSpy = vi.spyOn(arenaRepository, "cancelIfLobby").mockRejectedValueOnce(new Error("db unavailable"));
    try {
      await orchestrator.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(15));
      await expect(orchestrator.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(15.2))).rejects.toThrow(
        "db unavailable",
      );
      expect((await arenaRepository.findById(arena1.id))?.status).toBe("lobby");

      await orchestrator.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(15.4));
    } finally {
      cancelSpy.mockRestore();
    }

    expect(await arenaRepository.findById(arena1.id)).toMatchObject({ status: "cancelled", cancelledReason: "forfeit" });
    const match2 = (await matchRepository.listBySeriesId(series.id)).find((m) => m.id !== match1.id)!;
    matchIds.push(match2.id);
    const arena2 = (await arenaRepository.findByMatchId(match2.id))!;
    arenaIds.push(arena2.id);
    expect(arena2.status).toBe("lobby");
    await writeQueue.drain();
  });

  it("does not no-show a restored lobby Arena #2 by measuring from the Series' scheduled start", async () => {
    const at = clockFrom(new Date(Date.now() + 24 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const first = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await first.poll(snapshot(matchTeamIds, {}), at(-10));
    await first.poll(snapshot(matchTeamIds, { hasLiveGame: true }), at(0));
    await first.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(90));
    const matches = await matchRepository.listBySeriesId(series.id);
    expect(matches).toHaveLength(2);
    matchIds.push(...matches.map((m) => m.id));
    for (const m of matches) arenaIds.push((await arenaRepository.findByMatchId(m.id))!.id);
    await writeQueue.drain();

    const restored = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await restored.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(100));

    const match2 = matches.find((m) => m.discipline === "cs2" && m.seriesMatchIndex === 2)!;
    expect((await arenaRepository.findByMatchId(match2.id))?.status).toBe("lobby");
    expect((await seriesRepository.findById(series.id))?.status).toBe("active");
  });

  it("restores over a forfeit-cancelled arena without ending the Series", async () => {
    const at = clockFrom(new Date(Date.now() + 18 * 60 * MIN).toISOString());
    const series = await seriesRepository.upsertByGridSeriesId(`int-test-${randomUUID()}`, {
      format: 3,
      scheduledStartTime: new Date(at(0)),
    });
    seriesIds.push(series.id);
    const matchTeamIds = await synchronizeTestTeams(series.id);

    const writeQueue = new WriteQueue();
    const first = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    await first.poll(snapshot(matchTeamIds, {}), at(-10));
    const match1 = (await matchRepository.listBySeriesId(series.id))[0]!;
    matchIds.push(match1.id);
    const arena1 = (await arenaRepository.findByMatchId(match1.id))!;
    arenaIds.push(arena1.id);
    await writeQueue.drain();

    // Simulates a crash after the forfeit cancellation committed but before the next arena opened.
    expect(await arenaRepository.cancelIfLobby(arena1.id, "forfeit")).toBeDefined();

    const restored = await Cs2SeriesOrchestrator.create(series, { writeQueue, entryFeeLamports: 1000 });
    expect((await seriesRepository.findById(series.id))?.status).toBe("active");

    await restored.poll(snapshot(matchTeamIds, {}), at(1));
    expect((await seriesRepository.findById(series.id))?.status).toBe("active");
    expect(await matchRepository.listBySeriesId(series.id)).toHaveLength(1);

    // Self-heal: the still-visible forfeit score re-drives the cancel (a no-op now) and opens map 2.
    await restored.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(15));
    await restored.poll(snapshot(matchTeamIds, { teams: [1, 0] }), at(15.2));
    const match2 = (await matchRepository.listBySeriesId(series.id)).find((m) => m.id !== match1.id)!;
    matchIds.push(match2.id);
    const arena2 = (await arenaRepository.findByMatchId(match2.id))!;
    arenaIds.push(arena2.id);

    await addPaidPass(arena2.id);
    await addPaidPass(arena2.id);
    await restored.poll(snapshot(matchTeamIds, { teams: [1, 0], hasLiveGame: true }), at(20));
    expect((await arenaRepository.findById(arena2.id))?.status).toBe("live");
    expect((await seriesRepository.findById(series.id))?.status).toBe("active");
    await writeQueue.drain();
  });
});
