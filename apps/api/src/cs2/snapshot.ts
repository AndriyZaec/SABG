import { z } from "zod";
import type { Cs2Clock, Cs2GameSnapshot, Cs2TeamStats } from "@arena/contracts";
import type { Cs2TeamIdentityMap } from "./team-identity.js";

const WeaponKillSchema = z.object({
  weaponName: z.string(),
  count: z.number(),
});

const PlayerSchema = z.object({
  id: z.string(),
  kills: z.number(),
});

const GameTeamSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  score: z.number(),
  deaths: z.number(),
  weaponKills: z.array(WeaponKillSchema),
  players: z.array(PlayerSchema),
});

const ClockSchema = z.object({
  ticking: z.boolean(),
  currentSeconds: z.number(),
});

const GameSchema = z.object({
  sequenceNumber: z.union([z.number(), z.string().regex(/^\d+$/)])
    .transform(Number).pipe(z.number().int().positive()).optional().catch(undefined),
  clock: ClockSchema,
  teams: z.array(GameTeamSchema),
});

const SeriesStateSchema = z
  .object({
    format: z.string().optional(),
    games: z.array(GameSchema).optional(),
  })
  .passthrough();

const RawResponseSchema = z
  .object({
    data: z
      .object({
        seriesState: SeriesStateSchema.nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export type Cs2SnapshotObservation =
  | { kind: "live"; snapshot: Cs2GameSnapshot; sequenceNumber?: number }
  | { kind: "no_live_game" }
  | { kind: "invalid" };

/** Only an explicit empty game list is evidence that a live map ended. */
export function observeSnapshot(raw: unknown, identities: Cs2TeamIdentityMap): Cs2SnapshotObservation {
  const parsed = RawResponseSchema.safeParse(raw);
  if (!parsed.success) return { kind: "invalid" };

  const games = parsed.data.data?.seriesState?.games;
  if (games === undefined) return { kind: "invalid" };
  if (games.length === 0) return { kind: "no_live_game" };

  const game = games?.[0];
  if (game === undefined) return { kind: "invalid" };

  // A non-pair cannot be diffed and is not evidence that the map ended.
  if (game.teams.length !== 2) return { kind: "invalid" };

  const [a, b] = game.teams;
  if (a === undefined || b === undefined) return { kind: "invalid" };
  if (a.id === b.id) return { kind: "invalid" };

  const firstIdentity = identities.get(a.id);
  const secondIdentity = identities.get(b.id);
  if (firstIdentity === undefined || secondIdentity === undefined || firstIdentity.teamId === secondIdentity.teamId) {
    return { kind: "invalid" };
  }

  const toTeamStats = (
    t: (typeof game.teams)[number],
    identity: typeof firstIdentity,
  ): Cs2TeamStats => ({
    teamId: identity.teamId,
    name: identity.name,
    score: t.score,
    deaths: t.deaths,
    weaponKills: t.weaponKills,
    players: t.players,
  });

  return {
    kind: "live",
    snapshot: { teams: [toTeamStats(a, firstIdentity), toTeamStats(b, secondIdentity)], clock: game.clock },
    ...(game.sequenceNumber !== undefined ? { sequenceNumber: game.sequenceNumber } : {}),
  };
}

const FinishedMapEnvelopeSchema = z.object({
  data: z.object({ seriesState: z.object({ mapScores: z.array(z.unknown()) }) }),
});
const FinishedMapIdentitySchema = GameSchema.pick({ sequenceNumber: true }).extend({ finished: z.literal(true) });

/** Read the detailed terminal frame for the same map; never use a score-only frame as stats. */
export function parseFinishedMapSnapshot(raw: unknown, sequenceNumber: number, identities: Cs2TeamIdentityMap): Cs2GameSnapshot | undefined {
  const envelope = FinishedMapEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return undefined;
  const matching = envelope.data.data.seriesState.mapScores.filter((map) => {
    const parsed = FinishedMapIdentitySchema.safeParse(map);
    return parsed.success && parsed.data.sequenceNumber === sequenceNumber;
  });
  if (matching.length !== 1) return undefined;
  return parseSnapshot({ data: { seriesState: { games: matching } } }, identities);
}

export function parseSnapshot(raw: unknown, identities: Cs2TeamIdentityMap): Cs2GameSnapshot | undefined {
  const observation = observeSnapshot(raw, identities);
  return observation.kind === "live" ? observation.snapshot : undefined;
}

// Separates the short freeze-time clock from the reset live-round clock.
const ROUND_RESET_THRESHOLD_SECONDS = 30;

/** Detects the freeze-time to live-round clock reset; ticking excludes paused warmup and halftime. */
export function isRoundLive(before: Cs2GameSnapshot, after: Cs2GameSnapshot): boolean {
  return after.clock.ticking && after.clock.currentSeconds > before.clock.currentSeconds + ROUND_RESET_THRESHOLD_SECONDS;
}

/** GRID does not expose this directly; 0-0 is round 1. */
export function deriveRoundNumber(snapshot: Cs2GameSnapshot): number {
  return snapshot.teams[0].score + snapshot.teams[1].score + 1;
}

export function parseFormat(raw: string | undefined): number | undefined {
  const match = raw?.match(/^best-of-(\d+)$/);
  if (match?.[1] === undefined) return undefined;
  const n = Number(match[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}
