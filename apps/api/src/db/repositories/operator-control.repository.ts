import type { AdminOverviewStats, SeriesStatus } from "@arena/contracts";
import { and, count, eq, sql } from "drizzle-orm";
import { db } from "../client.js";
import { arenaResults, arenas, cs2Competitions, cs2OpponentEntries, entryPasses, matches, series, settings } from "../schema.js";
import { CS2_ACTIVE_TOURNAMENT_SETTING } from "./settings.repository.js";

export interface OperatorSeriesState {
  id: string;
  status: SeriesStatus;
  priority: boolean;
  skipRequested: boolean;
  streamUrl: string | null;
}

export const operatorControlRepository = {
  async readOverviewStats(): Promise<AdminOverviewStats> {
    const [stats] = await db.execute<AdminOverviewStats>(sql`
      with played as (
        select ${arenaResults.arenaId} as arena_id, ${arenaResults.competitionId} as competition_id,
               ${arenaResults.userId} as user_id
        from ${arenaResults}
        join ${arenas} on ${arenas.id} = ${arenaResults.arenaId}
        where ${arenas.status} = 'finished'
      ), human_participation as (
        select played.user_id, count(distinct played.arena_id) as games
        from played
        where not exists (
          select 1 from ${cs2OpponentEntries}
          where ${cs2OpponentEntries.arenaId} = played.arena_id and ${cs2OpponentEntries.userId} = played.user_id
        )
        group by played.user_id
      )
      select
        (select count(distinct competition_id)::int from played) as "eventsPlayed",
        (select count(*)::int from ${series} where ${series.status} = 'decided') as "completedSeries",
        (select count(distinct arena_id)::int from played) as "playedArenas",
        count(*)::int as "humanPlayers",
        (count(*) filter (where games >= 2))::int as "repeatPlayers",
        (select coalesce(sum(${entryPasses.amountLamports}), 0)::text from ${entryPasses}
          join ${arenas} on ${arenas.id} = ${entryPasses.arenaId}
          join ${matches} on ${matches.id} = ${arenas.matchId}
          where ${matches.discipline} = 'cs2' and ${arenas.onchainArenaId} is not null) as "entryVolumeLamports"
      from human_participation
    `);
    if (stats === undefined) throw new Error("Overview stats aggregation returned no row");
    return stats;
  },

  async findTournamentStream(gridTournamentId: string) {
    const [row] = await db.select({ streamUrl: cs2Competitions.streamUrl }).from(cs2Competitions)
      .where(eq(cs2Competitions.gridTournamentId, gridTournamentId));
    return row;
  },

  async setTournamentStream(gridTournamentId: string, streamUrl: string | null) {
    await db.update(cs2Competitions).set({ streamUrl, updatedAt: new Date() })
      .where(eq(cs2Competitions.gridTournamentId, gridTournamentId));
  },
  async readRuntimeState(): Promise<{
    runningSeriesIds: string[];
    unfinishedArenaCount: number;
  }> {
    const runningRows = await db
      .selectDistinct({ gridSeriesId: series.gridSeriesId })
      .from(series)
      .innerJoin(matches, eq(matches.seriesId, series.id))
      .innerJoin(arenas, eq(arenas.matchId, matches.id))
      .innerJoin(cs2Competitions, eq(series.competitionId, cs2Competitions.id))
      .innerJoin(settings, and(
        eq(settings.name, CS2_ACTIVE_TOURNAMENT_SETTING),
        eq(settings.value, cs2Competitions.gridTournamentId),
      ))
      .where(eq(series.status, "active"));
    const [unfinished] = await db
      .select({ value: count() })
      .from(arenas)
      .innerJoin(matches, eq(arenas.matchId, matches.id))
      .where(and(
        eq(matches.discipline, "cs2"),
        sql`${arenas.status} not in ('finished', 'cancelled')`,
      ));
    return {
      runningSeriesIds: runningRows.map((row) => row.gridSeriesId),
      unfinishedArenaCount: unfinished?.value ?? 0,
    };
  },

  async findSeries(gridSeriesId: string): Promise<OperatorSeriesState | undefined> {
    const [row] = await db.select({
      id: series.id,
      status: series.status,
      priority: series.priority,
      skipRequested: series.skipRequested,
      streamUrl: series.streamUrl,
    }).from(series).where(eq(series.gridSeriesId, gridSeriesId));
    return row;
  },

  async setSeriesPriority(gridSeriesId: string, priority: boolean): Promise<boolean> {
    const rows = await db.update(series)
      .set({ priority, updatedAt: new Date() })
      .where(and(eq(series.gridSeriesId, gridSeriesId), eq(series.status, "active")))
      .returning({ id: series.id });
    return rows.length === 1;
  },

  async setSeriesStream(gridSeriesId: string, streamUrl: string | null): Promise<boolean> {
    const rows = await db.update(series)
      .set({ streamUrl, updatedAt: new Date() })
      .where(and(eq(series.gridSeriesId, gridSeriesId), eq(series.status, "active")))
      .returning({ id: series.id });
    return rows.length === 1;
  },

  async requestSeriesSkip(gridSeriesId: string): Promise<boolean> {
    const rows = await db.update(series)
      .set({ skipRequested: true, updatedAt: new Date() })
      .where(and(
        eq(series.gridSeriesId, gridSeriesId),
        eq(series.status, "active"),
        sql`not exists (
          select 1 from ${matches}
          inner join ${arenas} on ${arenas.matchId} = ${matches.id}
          inner join ${entryPasses} on ${entryPasses.arenaId} = ${arenas.id}
          where ${matches.seriesId} = ${series.id} and ${entryPasses.status} = 'paid'
        )`,
      ))
      .returning({ id: series.id });
    return rows.length === 1;
  },

  async hasPaidEntry(gridSeriesId: string): Promise<boolean> {
    const [row] = await db.select({ value: sql<boolean>`true` })
      .from(entryPasses)
      .innerJoin(arenas, eq(entryPasses.arenaId, arenas.id))
      .innerJoin(matches, eq(arenas.matchId, matches.id))
      .innerJoin(series, eq(matches.seriesId, series.id))
      .where(and(eq(series.gridSeriesId, gridSeriesId), eq(entryPasses.status, "paid")))
      .limit(1);
    return row !== undefined;
  },

};
