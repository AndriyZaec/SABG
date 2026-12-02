import { randomUUID } from "node:crypto";
import { defaultCs2FixturePath, defaultCs2FixtureTeamIdentities, loadCs2Fixture, replayCs2Fixture } from "./fixture.js";
import { replayCs2Arena } from "./opponent-replay.js";

const [count = "1", fixturePath = defaultCs2FixturePath()] = process.argv.slice(2);
if (!/^[012]$/.test(count)) throw new Error("Usage: pnpm cs2:replay [0|1|2] [fixture path]");
const [first, second] = defaultCs2FixtureTeamIdentities.values();
if (first === undefined || second === undefined) throw new Error("Missing CS2 fixture teams");

const { signals } = replayCs2Fixture(loadCs2Fixture(fixturePath));
const result = replayCs2Arena(signals, {
  players: Array.from({ length: Number(count) }, (_, i) => ({
    userId: randomUUID(),
    username: `Player ${i + 1}`,
    answerFor: () => i === 0 ? "yes" : "no",
  })),
  teams: [first, second],
  random: Math.random,
});
console.log(JSON.stringify(result, null, 2));
