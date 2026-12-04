import { randomUUID } from "node:crypto";
import type { Answer, Cs2GameSnapshot, Cs2MatchSignal, Cs2TeamIdentity, PredictionRound, Uuid } from "@arena/contracts";
import { createInMemoryRuntimeStores } from "../gateway/stores/in-memory-stores.js";
import { MatchSignalBus } from "../ingestion/event-bus.js";
import { Cs2ArenaRuntime } from "./arena-runtime.js";
import { decideCs2OpponentAnswer, type Cs2OpponentContext } from "./opponent-strategy.js";
import type { Cs2QuestionProvider } from "./question-provider.js";
import { completedRoundWeaponKills } from "./round-weapon-kills.js";

const MATCH_ID: Uuid = "00000000-0000-4000-8000-000000000001";
const ARENA_ID: Uuid = "00000000-0000-4000-8000-000000000002";

interface ReplayPlayer {
  userId: Uuid;
  username: string;
  answerFor(round: PredictionRound): Answer | undefined;
}

interface ReplayOptions {
  players: readonly ReplayPlayer[];
  teams: readonly [Cs2TeamIdentity, Cs2TeamIdentity];
  random: () => number;
  questionProvider?: Cs2QuestionProvider;
}

/** Headless local replay. The recording clock controls when the opponent may submit. */
export function replayCs2Arena(signals: readonly Cs2MatchSignal[], options: ReplayOptions) {
  const { players, teams, random, questionProvider } = options;
  if (players.length === 0) return { status: "cancelled", reason: "insufficient_players" } as const;
  const openedAt = signals[0]?.timestamp;
  if (openedAt === undefined) throw new Error("Cannot replay an empty CS2 recording");

  const bus = new MatchSignalBus();
  const opponentId = players.length === 1 ? randomUUID() : undefined;
  const playerIds = players.map(({ userId }) => userId);
  const stores = createInMemoryRuntimeStores(ARENA_ID, playerIds);
  const opponentAnswers: { roundNumber: number; answer: Answer; delayMs: number }[] = [];
  const completedRounds: Cs2OpponentContext["completedRounds"][number][] = [];
  let score: NonNullable<Cs2OpponentContext["score"]> = [
    { teamId: teams[0].teamId, score: 0 }, { teamId: teams[1].teamId, score: 0 },
  ];
  let replayTime = Date.parse(openedAt);
  let lastSnapshot: Cs2GameSnapshot | undefined;
  let lock: { roundNumber: number; snapshot: Cs2GameSnapshot } | undefined;
  let pending: { roundId: Uuid; roundNumber: number; dueAt: number; answer: Answer; delayMs: number } | undefined;

  const runtime = new Cs2ArenaRuntime({
    arenaId: ARENA_ID,
    matchId: MATCH_ID,
    mode: "classic",
    teams,
    bus,
    ...stores,
    roster: players.map(({ userId, username }) => ({ userId, username, joinedAt: openedAt })),
    ...(questionProvider === undefined ? {} : { questionProvider }),
    broadcaster: {
      broadcast(_arenaId, message) {
        if (message.type === "round.lock" || message.type === "round.void") {
          if (pending?.roundId === message.roundId) pending = undefined;
        }
        if (message.type === "arena.finished") pending = undefined;
        if (message.type !== "round.open") return;
        const { round } = message;
        for (const player of players) {
          const answer = player.answerFor(round);
          if (answer !== undefined) runtime.submitAnswer(player.userId, round.id, answer);
        }
        const question = round.settlementCondition;
        if (opponentId === undefined || runtime.statusFor(opponentId) !== "active" || question.discipline !== "cs2") return;
        const decision = decideCs2OpponentAnswer({ question, score, completedRounds }, random);
        pending = {
          roundId: round.id,
          roundNumber: question.roundNumber,
          ...decision,
          dueAt: replayTime + decision.delayMs,
        };
      },
      sendToUser() {},
    },
  });

  if (opponentId !== undefined) runtime.join(opponentId, "Replay opponent", openedAt);
  runtime.openRoundOne(openedAt);

  function submitDueAnswer(timestamp: number): void {
    // If lock and the scheduled answer are simultaneous, the feed takes precedence.
    if (opponentId === undefined || pending === undefined || pending.dueAt >= timestamp) return;
    const { roundId, roundNumber, answer, delayMs } = pending;
    pending = undefined;
    if (runtime.submitAnswer(opponentId, roundId, answer).ok) {
      opponentAnswers.push({ roundNumber, answer, delayMs });
    }
  }

  for (const signal of signals) {
    replayTime = Date.parse(signal.timestamp);
    submitDueAnswer(replayTime);
    if (signal.kind === "cs2_snapshot") lastSnapshot = signal.snapshot;
    if (signal.kind === "cs2_round_lock" && lastSnapshot !== undefined) {
      lock = { roundNumber: signal.roundNumber, snapshot: lastSnapshot };
    }
    if (signal.kind === "cs2_round_end") {
      const weaponsWithKills = lock?.roundNumber === signal.roundNumber
        ? completedRoundWeaponKills(lock.snapshot, signal.snapshot)
        : undefined;
      lock = undefined;
      const first = signal.snapshot.teams.find(({ teamId }) => teamId === score[0].teamId);
      const second = signal.snapshot.teams.find(({ teamId }) => teamId === score[1].teamId);
      if (first !== undefined && second !== undefined) {
        const a = first.score - score[0].score;
        const b = second.score - score[1].score;
        if ((a === 1 && b === 0) || (a === 0 && b === 1)) {
          completedRounds.push({
            roundNumber: signal.roundNumber,
            winnerTeamId: a === 1 ? first.teamId : second.teamId,
            ...(weaponsWithKills === undefined ? {} : { weaponsWithKills }),
          });
        }
        score = [{ teamId: first.teamId, score: first.score }, { teamId: second.teamId, score: second.score }];
      }
    }
    bus.publish(signal);
  }

  const winners = runtime.finalWinners();
  const result = { opponentId, opponentAnswers, leaderboard: runtime.leaderboardSnapshot() };
  return winners === undefined
    ? { status: "in_progress", ...result } as const
    : { status: "finished", winners, ...result } as const;
}
