import type { Cs2SettlementCondition } from "@arena/contracts";
import { expect, it } from "vitest";
import { cs2OpponentYesChance } from "../opponent-strategy.js";

it("uses only known observations from completed rounds of the same type", () => {
  const question: Cs2SettlementCondition = {
    discipline: "cs2", topic: "weapon_kill", params: { weapon: "awp" }, roundNumber: 6, resolve: "snapshot_diff",
  };
  const prior = cs2OpponentYesChance({ question, completedRounds: [] });
  const pastWithoutKills = { roundNumber: 3, winnerTeamId: "A", weaponsWithKills: [] };
  const updated = cs2OpponentYesChance({ question, completedRounds: [pastWithoutKills] });
  expect(updated).toBeLessThan(prior);

  expect(cs2OpponentYesChance({
    question,
    completedRounds: [
      { roundNumber: 1, winnerTeamId: "A", weaponsWithKills: ["awp"] },
      { roundNumber: 2, winnerTeamId: "A" },
      pastWithoutKills,
      { roundNumber: 6, winnerTeamId: "A", weaponsWithKills: ["awp"] },
    ],
  })).toBe(updated);
});
