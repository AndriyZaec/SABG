import type { Answer, Cs2SettlementCondition, Cs2TeamId, Cs2TeamStats, Cs2Weapon } from "@arena/contracts";
import { isCs2PistolRound } from "./weights.js";

type TeamScore = Pick<Cs2TeamStats, "teamId" | "score">;

export interface Cs2OpponentContext {
  question: Cs2SettlementCondition;
  /** Public score from before the prediction round, when available. */
  score?: readonly [TeamScore, TeamScore];
  /** Completed rounds from this map, oldest first. */
  completedRounds: readonly {
    roundNumber: number;
    winnerTeamId: Cs2TeamId;
    /** Omitted when the round has no reliable weapon-kill baseline. */
    weaponsWithKills?: readonly Cs2Weapon[];
  }[];
}

const WEAPON_YES: Readonly<Record<Cs2Weapon, number>> = {
  awp: 0.55,
  ak47: 0.75,
  usp_silencer: 0.10,
  deagle: 0.20,
  molotov: 0.10,
  glock: 0.10,
  tec9: 0.10,
  hegrenade: 0.05,
};

function teamWinChance({ question, score, completedRounds }: Cs2OpponentContext): number {
  const target = score?.find(({ teamId }) => teamId === question.params.targetTeamId);
  const rival = score?.find(({ teamId }) => teamId !== question.params.targetTeamId);
  if (target === undefined || rival === undefined) return 0.5;

  const recent = completedRounds.filter(({ roundNumber, winnerTeamId }) =>
    roundNumber < question.roundNumber && (winnerTeamId === target.teamId || winnerTeamId === rival.teamId)).slice(-5);
  const recentWins = recent.filter(({ winnerTeamId }) => winnerTeamId === target.teamId).length;
  const lead = (target.score - rival.score) / (target.score + rival.score + 6);
  const form = (2 * recentWins - recent.length) / 5;
  return 0.5 + 0.15 * lead + 0.1 * form;
}

function weaponKillChance(weapon: Cs2Weapon, { question, completedRounds }: Cs2OpponentContext): number {
  const pistol = isCs2PistolRound(question.roundNumber);
  const prior = pistol && (weapon === "glock" || weapon === "usp_silencer") ? 0.85 : WEAPON_YES[weapon];
  const recent = completedRounds.filter(({ roundNumber, weaponsWithKills }) =>
    roundNumber < question.roundNumber && isCs2PistolRound(roundNumber) === pistol && weaponsWithKills !== undefined).slice(-8);
  const hits = recent.filter(({ weaponsWithKills }) => weaponsWithKills?.includes(weapon)).length;
  // Keep sparse observations from overwhelming the starting estimate.
  const priorWeight = 8;
  return (prior * priorWeight + hits) / (priorWeight + recent.length);
}

// Starting heuristics, not calibrated odds. All inputs are available before lock.
export function cs2OpponentYesChance(context: Cs2OpponentContext): number {
  const { question, score } = context;
  const { weapon, y } = question.params;
  switch (question.topic) {
    case "round_winner":
    case "pistol_round":
      return teamWinChance(context);
    case "weapon_kill":
      return weapon === undefined ? 0.5 : weaponKillChance(weapon, context);
    case "team_ace":
      return 0.05;
    case "multikill":
      return y === undefined ? 0.5 : Math.max(0.05, 0.95 - 0.22 * (y - 1));
    case "survivors_team":
      return y === undefined ? 0.5 : teamWinChance(context) * Math.max(0.05, 1 - 0.2 * y);
    case "survivors_round":
      return y === undefined ? 0.5 : Math.max(0.05, 0.95 - 0.17 * y);
    case "ot_score": {
      if (question.roundNumber !== 24) return 0.05;
      if (score === undefined) return 0.5;
      const [a, b] = score;
      return (a.score === 11 && b.score === 12) || (a.score === 12 && b.score === 11) ? 0.5 : 0.05;
    }
  }
}

/** Random samples are injected so recorded games can replay reproducibly. */
export function decideCs2OpponentAnswer(
  context: Cs2OpponentContext,
  random: () => number,
): { answer: Answer; delayMs: number } {
  const answer = random() < cs2OpponentYesChance(context) ? "yes" : "no";
  const delayMs = 750 + Math.floor(random() * 2_251);
  return { answer, delayMs };
}
