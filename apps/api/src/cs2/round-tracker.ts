// Score changes end rounds; the next clock reset locks the next round. A mid-round first poll does
// not synthesize an unobserved lock.

import type { Cs2GameSnapshot, Cs2MatchSignal, IsoDateTime } from "@arena/contracts";
import { deriveRoundNumber, isRoundLive } from "./snapshot.js";

export interface Cs2TrackerState {
  readonly mapSequenceNumber?: number;
  readonly lastSnapshot: Cs2GameSnapshot | undefined;
  readonly roundInProgress: number | undefined;
  /** Baseline is absent when polling began after the round lock. */
  readonly lockSnapshot: Cs2GameSnapshot | undefined;
  readonly lockedRound: number | undefined;
}

export function initialCs2TrackerState(): Cs2TrackerState {
  return { lastSnapshot: undefined, roundInProgress: undefined, lockSnapshot: undefined, lockedRound: undefined };
}

function haveSameTeams(before: Cs2GameSnapshot, after: Cs2GameSnapshot): boolean {
  const beforeIds = new Set(before.teams.map((team) => team.teamId));
  const afterIds = new Set(after.teams.map((team) => team.teamId));
  return beforeIds.size === 2 && afterIds.size === 2 && after.teams.every((team) => beforeIds.has(team.teamId));
}

/** Emits round end before round lock when both are observed in one poll. */
export function trackCs2Poll(
  state: Cs2TrackerState,
  snapshot: Cs2GameSnapshot | undefined,
  timestamp: IsoDateTime,
  finishedMapSnapshot?: Cs2GameSnapshot,
): { state: Cs2TrackerState; signals: Cs2MatchSignal[] } {
  if (snapshot === undefined) {
    if (state.lastSnapshot === undefined) return { state, signals: [] };
    const signals: Cs2MatchSignal[] = [];
    const { lockedRound, lockSnapshot, roundInProgress } = state;
    if (finishedMapSnapshot !== undefined && lockSnapshot !== undefined && lockedRound !== undefined
      && lockedRound === roundInProgress && haveSameTeams(lockSnapshot, finishedMapSnapshot)
      && deriveRoundNumber(lockSnapshot) === lockedRound && deriveRoundNumber(finishedMapSnapshot) === lockedRound + 1
      && finishedMapSnapshot.teams.every((team) => {
        const before = lockSnapshot.teams.find((candidate) => candidate.teamId === team.teamId)!;
        return Number.isInteger(team.score) && (team.score === before.score || team.score === before.score + 1);
      })) {
      signals.push({ kind: "cs2_round_end", roundNumber: lockedRound, snapshot: finishedMapSnapshot, timestamp });
    }
    signals.push({ kind: "cs2_match_end", timestamp });
    return { state: initialCs2TrackerState(), signals };
  }

  const signals: Cs2MatchSignal[] = [{ kind: "cs2_snapshot", snapshot, timestamp }];
  const currentRoundByScore = deriveRoundNumber(snapshot);

  if (state.lastSnapshot !== undefined && !haveSameTeams(state.lastSnapshot, snapshot)) {
    return {
      state: { ...initialCs2TrackerState(), lastSnapshot: snapshot, roundInProgress: currentRoundByScore },
      signals,
    };
  }

  let nextState = state;

  if (state.roundInProgress === undefined) {
    nextState = { ...nextState, roundInProgress: currentRoundByScore };
  } else if (currentRoundByScore !== state.roundInProgress) {
    const roundsAdvanced = currentRoundByScore - state.roundInProgress;
    // A feed gap spanning multiple rounds cannot safely attribute stat changes to one round.
    if (roundsAdvanced === 1 && state.lockSnapshot !== undefined) {
      signals.push({
        kind: "cs2_round_end",
        roundNumber: state.roundInProgress,
        snapshot,
        timestamp,
      });
    }
    nextState = {
      ...nextState,
      roundInProgress: currentRoundByScore,
      ...(roundsAdvanced === 1 ? {} : { lockSnapshot: undefined }),
    };
  }

  if (state.lastSnapshot !== undefined && isRoundLive(state.lastSnapshot, snapshot) && nextState.lockedRound !== currentRoundByScore) {
    signals.push({ kind: "cs2_round_lock", roundNumber: currentRoundByScore, timestamp });
    nextState = { ...nextState, lockSnapshot: snapshot, lockedRound: currentRoundByScore };
  }

  return { state: { ...nextState, lastSnapshot: snapshot }, signals };
}
