import { describe, expect, it } from "vitest";
import type { Cs2MatchSignal } from "@arena/contracts";
import { defaultCs2FixturePath, defaultCs2FixtureTeamIdentities, loadCs2Fixture, replayCs2Fixture } from "../fixture.js";
import { replayCs2Arena } from "../opponent-replay.js";

const [firstTeam, secondTeam] = defaultCs2FixtureTeamIdentities.values();
if (firstTeam === undefined || secondTeam === undefined) throw new Error("Missing CS2 fixture teams");
const teams = [firstTeam, secondTeam] as const;
const player = { userId: "00000000-0000-4000-8000-000000000010", username: "Player", answerFor: () => undefined };

describe("CS2 opponent replay", () => {
  const { signals } = replayCs2Fixture(loadCs2Fixture(defaultCs2FixturePath()));

  it("cancels an empty arena", () => {
    expect(replayCs2Arena(signals, { players: [], teams, random: () => 0 })).toEqual({
      status: "cancelled", reason: "insufficient_players",
    });
  });

  it("lets the opponent answer round one and win through Classic scoring", () => {
    const result = replayCs2Arena(signals, {
      players: [player], teams, random: () => 0,
      questionProvider: {
        generate: ({ roundNumber }) => ({
          question: "Will the first team win?",
          settlementCondition: {
            discipline: "cs2", topic: "round_winner", params: { targetTeamId: teams[0].teamId },
            roundNumber, resolve: "snapshot_diff",
          },
        }),
      },
    });
    expect(result.status).toBe("finished");
    if (result.status !== "finished") throw new Error("Expected a winner");
    expect(result.opponentAnswers[0]).toEqual({ roundNumber: 1, answer: "yes", delayMs: 750 });
    expect(result.winners).toEqual([result.opponentId]);
    expect(result.leaderboard[0]).toMatchObject({ userId: result.opponentId, status: "winner", score: expect.any(Number) });
    expect(result.leaderboard[0]!.score).toBeGreaterThan(0);
  });

  it("does not submit when the lock arrives at the scheduled answer time", () => {
    const first = signals[0]!;
    const lockAt = new Date(Date.parse(first.timestamp) + 750).toISOString();
    const shortWindow: Cs2MatchSignal[] = [first, { kind: "cs2_round_lock", roundNumber: 1, timestamp: lockAt }];
    expect(replayCs2Arena(shortWindow, { players: [player], teams, random: () => 0 })).toMatchObject({
      status: "in_progress", opponentAnswers: [],
    });
  });

  it("does not add an opponent with two players", () => {
    const second = { ...player, userId: "00000000-0000-4000-8000-000000000011" };
    const result = replayCs2Arena(signals, { players: [player, second], teams, random: () => 0 });
    if (result.status === "cancelled") throw new Error("Expected a playable arena");
    expect(result.opponentId).toBeUndefined();
    expect(result.opponentAnswers).toEqual([]);
    expect(result.leaderboard.map(({ userId }) => userId).sort()).toEqual([player.userId, second.userId]);
  });
});
