import {
  ANSWERS,
  ARENA_MODES,
  ARENA_PLAYER_STATUSES,
  ARENA_STATUSES,
  CS2_SERIES_LIFECYCLES,
  DISCIPLINES,
  LEADERBOARD_MARK_ACTIONS,
  LEADERBOARD_MARK_STATUSES,
  LEADERBOARD_SCOPE_STATUSES,
  ENTRY_PASS_STATUSES,
  MATCH_PERIODS,
  MATCH_STATUSES,
  PAYOUT_STATUSES,
  PREDICTION_RESULTS,
  ROUND_STATUSES,
  SERIES_STATUSES,
  SETTLED_BY_VALUES,
  TARGET_EVENT_TYPES,
  TEAM_SIDES,
} from "@arena/contracts";
import type { AdminMutationCommand, ArenaCancelledReason, OperatorAuditDetails, OperatorAuditResult, RoundSurvivalRule } from "@arena/contracts";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const matchStatusEnum = pgEnum("match_status", MATCH_STATUSES);
export const matchPeriodEnum = pgEnum("match_period", MATCH_PERIODS);
export const arenaStatusEnum = pgEnum("arena_status", ARENA_STATUSES);
export const arenaModeEnum = pgEnum("arena_mode", ARENA_MODES);
export const arenaPlayerStatusEnum = pgEnum("arena_player_status", ARENA_PLAYER_STATUSES);
export const entryPassStatusEnum = pgEnum("entry_pass_status", ENTRY_PASS_STATUSES);
export const roundStatusEnum = pgEnum("round_status", ROUND_STATUSES);
export const settledByEnum = pgEnum("settled_by", SETTLED_BY_VALUES);
export const answerEnum = pgEnum("answer", ANSWERS);
export const predictionResultEnum = pgEnum("prediction_result", PREDICTION_RESULTS);
export const payoutStatusEnum = pgEnum("payout_status", PAYOUT_STATUSES);
export const targetEventTypeEnum = pgEnum("target_event_type", TARGET_EVENT_TYPES);
export const teamSideEnum = pgEnum("team_side", TEAM_SIDES);
export const disciplineEnum = pgEnum("discipline", DISCIPLINES);
export const seriesStatusEnum = pgEnum("series_status", SERIES_STATUSES);
export const cs2SeriesLifecycleEnum = pgEnum("cs2_series_lifecycle", CS2_SERIES_LIFECYCLES);
export const leaderboardScopeStatusEnum = pgEnum("leaderboard_scope_status", LEADERBOARD_SCOPE_STATUSES);
export const leaderboardMarkStatusEnum = pgEnum("leaderboard_mark_status", LEADERBOARD_MARK_STATUSES);
export const leaderboardMarkActionEnum = pgEnum("leaderboard_mark_action", LEADERBOARD_MARK_ACTIONS);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const users = pgTable("user", {
  id: uuid("id").primaryKey().defaultRandom(),
  walletAddress: text("wallet_address").notNull(),
  username: text("username").notNull(),
  avatar: text("avatar"),
  ...timestamps,
}, (t) => [
  uniqueIndex("user_wallet_address_idx").on(t.walletAddress),
  uniqueIndex("user_custom_nickname_idx").on(sql`lower(${t.username})`)
    .where(sql`left(lower(${t.username}), 4) <> 'fan_'`),
]);

export const pushSubscriptions = pgTable("push_subscription", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  endpoint: text("endpoint").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  ...timestamps,
}, (t) => [
  uniqueIndex("push_subscription_endpoint_idx").on(t.endpoint),
  index("push_subscription_user_id_idx").on(t.userId),
]);

export const cs2Competitions = pgTable("cs2_competition", {
  id: uuid("id").primaryKey().defaultRandom(),
  gridTournamentId: text("grid_tournament_id").notNull(),
  name: text("name").notNull(),
  shortName: text("short_name"),
  logoUrl: text("logo_url"),
  streamUrl: text("stream_url"),
  ...timestamps,
}, (t) => [
  uniqueIndex("cs2_competition_grid_tournament_id_idx").on(t.gridTournamentId),
  check("cs2_competition_grid_tournament_id_not_blank", sql`btrim(${t.gridTournamentId}) <> ''`),
  check("cs2_competition_name_not_blank", sql`btrim(${t.name}) <> ''`),
]);

export const series = pgTable("series", {
  id: uuid("id").primaryKey().defaultRandom(),
  gridSeriesId: text("grid_series_id").notNull().unique(),
  competitionId: uuid("competition_id").references(() => cs2Competitions.id, { onDelete: "restrict" }),
  format: integer("format").notNull(),
  scheduledStartTime: timestamp("scheduled_start_time", { withTimezone: true }).notNull(),
  status: seriesStatusEnum("status").notNull(),
  catalogLifecycle: cs2SeriesLifecycleEnum("catalog_lifecycle").notNull().default("unknown"),
  isSupported: boolean("is_supported").notNull().default(false),
  mapNames: text("map_names").array(),
  priority: boolean("priority").notNull().default(false),
  skipRequested: boolean("skip_requested").notNull().default(false),
  /** Operator-set Twitch, Kick, or YouTube URL, shown as a player on the arena page. */
  streamUrl: text("stream_url"),
  ...timestamps,
}, (t) => [
  index("series_competition_id_idx").on(t.competitionId),
  index("series_catalog_idx").on(t.isSupported, t.catalogLifecycle, t.scheduledStartTime),
  check("series_format_check", sql`${t.format} between 1 and 7`),
  check("series_stream_url_check", sql`${t.streamUrl} is null or ${t.streamUrl} ~ '^https://((twitch\\.tv|kick\\.com)/[A-Za-z0-9_-]+|www\\.youtube\\.com/watch\\?v=[A-Za-z0-9_-]{11})$'`),
]);

export const cs2SeriesFollows = pgTable("cs2_series_follow", {
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  seriesId: uuid("series_id")
    .notNull()
    .references(() => series.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.userId, t.seriesId], name: "cs2_series_follow_pk" }),
  index("cs2_series_follow_series_id_idx").on(t.seriesId),
]);

export const cs2Teams = pgTable("cs2_team", {
  id: uuid("id").primaryKey().defaultRandom(),
  gridTeamId: text("grid_team_id").notNull(),
  name: text("name").notNull(),
  shortName: text("short_name"),
  logoUrl: text("logo_url"),
  ...timestamps,
}, (t) => [
  uniqueIndex("cs2_team_grid_team_id_idx").on(t.gridTeamId),
  check("cs2_team_grid_team_id_not_blank", sql`btrim(${t.gridTeamId}) <> ''`),
  check("cs2_team_name_not_blank", sql`btrim(${t.name}) <> ''`),
]);

export const cs2SeriesParticipants = pgTable("cs2_series_participant", {
  seriesId: uuid("series_id")
    .notNull()
    .references(() => series.id, { onDelete: "cascade" }),
  teamId: uuid("team_id")
    .notNull()
    .references(() => cs2Teams.id, { onDelete: "restrict" }),
  displayOrder: smallint("display_order").notNull(),
  score: integer("score").notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.seriesId, t.teamId], name: "cs2_series_participant_pk" }),
  uniqueIndex("cs2_series_participant_order_idx").on(t.seriesId, t.displayOrder),
  index("cs2_series_participant_team_id_idx").on(t.teamId),
  check("cs2_series_participant_display_order_check", sql`${t.displayOrder} in (1, 2)`),
  check("cs2_series_participant_score_check", sql`${t.score} >= 0`),
]);

export const matches = pgTable("match", {
  id: uuid("id").primaryKey().defaultRandom(),
  discipline: disciplineEnum("discipline").notNull().default("soccer"),
  txoddsFixtureId: integer("txodds_fixture_id").unique(),
  seriesId: uuid("series_id").references(() => series.id),
  seriesMatchIndex: integer("series_match_index"),
  homeTeam: text("home_team"),
  awayTeam: text("away_team"),
  startTime: timestamp("start_time", { withTimezone: true }).notNull(),
  status: matchStatusEnum("status").notNull(),
  currentMinute: integer("current_minute").notNull(),
  period: matchPeriodEnum("period").notNull(),
  scoreHome: integer("score_home"),
  scoreAway: integer("score_away"),
  ...timestamps,
}, (t) => [
  uniqueIndex("match_teams_start_time_idx").on(t.homeTeam, t.awayTeam, t.startTime),
  index("match_series_id_idx").on(t.seriesId),
  uniqueIndex("match_series_match_index_idx").on(t.seriesId, t.seriesMatchIndex),
  check(
    "match_soccer_fields_check",
    sql`${t.discipline} <> 'soccer' OR (${t.homeTeam} IS NOT NULL AND ${t.awayTeam} IS NOT NULL AND ${t.scoreHome} IS NOT NULL AND ${t.scoreAway} IS NOT NULL)`,
  ),
  check(
    "match_cs2_fields_check",
    sql`${t.discipline} <> 'cs2' OR (${t.seriesId} IS NOT NULL AND ${t.seriesMatchIndex} IS NOT NULL AND ${t.homeTeam} IS NULL AND ${t.awayTeam} IS NULL AND ${t.scoreHome} IS NULL AND ${t.scoreAway} IS NULL)`,
  ),
]);

export const cs2MatchTeamScores = pgTable("cs2_match_team_score", {
  matchId: uuid("match_id")
    .notNull()
    .references(() => matches.id, { onDelete: "cascade" }),
  teamId: uuid("team_id")
    .notNull()
    .references(() => cs2Teams.id, { onDelete: "restrict" }),
  score: integer("score").notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.matchId, t.teamId], name: "cs2_match_team_score_pk" }),
  index("cs2_match_team_score_team_id_idx").on(t.teamId),
  check("cs2_match_team_score_score_check", sql`${t.score} >= 0`),
]);

export const arenas = pgTable("arena", {
  id: uuid("id").primaryKey().defaultRandom(),
  matchId: uuid("match_id")
    .notNull()
    .references(() => matches.id),
  status: arenaStatusEnum("status").notNull(),
  mode: arenaModeEnum("mode").notNull().default("hardcore"),
  activePlayersCount: integer("active_players_count").notNull(),
  entryFeeLamports: bigint("entry_fee_lamports", { mode: "number" }).notNull(),
  prizePoolLamports: bigint("prize_pool_lamports", { mode: "number" }).notNull(),
  escrowAccount: text("escrow_account").notNull(),
  onchainArenaId: bigint("onchain_arena_id", { mode: "number" }),
  cancelledReason: text("cancelled_reason"),
  cancellationIntent: text("cancellation_intent").$type<ArenaCancelledReason>(),
  finalCircleFromRound: integer("final_circle_from_round"),
  ...timestamps,
}, (t) => [
  index("arena_match_id_idx").on(t.matchId),
]);

export const entryPasses = pgTable("entry_pass", {
  id: uuid("id").primaryKey().defaultRandom(),
  arenaId: uuid("arena_id")
    .notNull()
    .references(() => arenas.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  walletAddress: text("wallet_address").notNull(),
  amountLamports: bigint("amount_lamports", { mode: "number" }).notNull(),
  txSignature: text("tx_signature").notNull(),
  status: entryPassStatusEnum("status").notNull(),
  purchasedAt: timestamp("purchased_at", { withTimezone: true }).notNull(),
  ...timestamps,
}, (t) => [
  uniqueIndex("entry_pass_arena_user_idx").on(t.arenaId, t.userId),
  index("entry_pass_arena_id_idx").on(t.arenaId),
]);

// Persist the signature before broadcast so a restarted process can reconcile a paid seat.
export const cs2Autoplayers = pgTable("cs2_autoplayer", {
  walletAddress: text("wallet_address").primaryKey(),
  name: text("name"),
  sealedSeed: text("sealed_seed").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  reservedArenaId: uuid("reserved_arena_id").references(() => arenas.id, { onDelete: "set null" }),
  ...timestamps,
});

export const cs2AutoplayerWithdrawals = pgTable("cs2_autoplayer_withdrawal", {
  id: uuid("id").primaryKey(),
  walletAddress: text("wallet_address").notNull().references(() => cs2Autoplayers.walletAddress),
  treasuryAddress: text("treasury_address").notNull(),
  lamports: bigint("lamports", { mode: "number" }).notNull(),
  feeLamports: bigint("fee_lamports", { mode: "number" }).notNull(),
  signature: text("signature").notNull().unique(),
  signedTransaction: text("signed_transaction").notNull(),
  lastValidBlockHeight: bigint("last_valid_block_height", { mode: "number" }).notNull(),
  status: text("status").$type<"pending" | "finalized" | "failed" | "expired">().notNull(),
  ...timestamps,
}, (t) => [uniqueIndex("cs2_autoplayer_pending_withdrawal_idx").on(t.walletAddress).where(sql`${t.status} = 'pending'`)]);

export const cs2OpponentEntries = pgTable("cs2_opponent_entry", {
  arenaId: uuid("arena_id").notNull().references(() => arenas.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id),
  walletAddress: text("wallet_address").notNull(),
  signature: text("signature").notNull().unique(),
  entryFeeLamports: bigint("entry_fee_lamports", { mode: "number" }).notNull(),
  txFeeLamports: bigint("tx_fee_lamports", { mode: "number" }),
  entryRentLamports: bigint("entry_rent_lamports", { mode: "number" }),
  ...timestamps,
}, (t) => [primaryKey({ columns: [t.arenaId, t.walletAddress] })]);

export const predictionRounds = pgTable("prediction_round", {
  id: uuid("id").primaryKey().defaultRandom(),
  arenaId: uuid("arena_id")
    .notNull()
    .references(() => arenas.id),
  matchId: uuid("match_id")
    .notNull()
    .references(() => matches.id),
  discipline: disciplineEnum("discipline").notNull().default("soccer"),
  windowStartMinute: integer("window_start_minute"),
  windowEndMinute: integer("window_end_minute"),
  roundNumber: integer("round_number"),
  question: text("question").notNull(),
  targetEventType: targetEventTypeEnum("target_event_type"),
  targetTeam: teamSideEnum("target_team"),
  settlementCondition: jsonb("settlement_condition").notNull(),
  status: roundStatusEnum("status").notNull(),
  correctAnswer: answerEnum("correct_answer"),
  openedAt: timestamp("opened_at", { withTimezone: true }),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  settledAt: timestamp("settled_at", { withTimezone: true }),
  settledBy: settledByEnum("settled_by"),
  survivalRuleApplied: text("survival_rule_applied").$type<RoundSurvivalRule>(),
  ...timestamps,
}, (t) => [
  index("prediction_round_arena_id_idx").on(t.arenaId),
  check("prediction_round_survival_rule_check", sql`${t.survivalRuleApplied} is null or (${t.discipline} = 'cs2' and ${t.status} = 'settled' and ${t.survivalRuleApplied} = 'no_correct_answers')`),
]);

export const arenaPlayers = pgTable("arena_player", {
  id: uuid("id").primaryKey().defaultRandom(),
  arenaId: uuid("arena_id")
    .notNull()
    .references(() => arenas.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  status: arenaPlayerStatusEnum("status").notNull(),
  score: integer("score").notNull(),
  joinedAt: timestamp("joined_at", { withTimezone: true }).notNull(),
  eliminatedRoundId: uuid("eliminated_round_id").references(() => predictionRounds.id),
  ...timestamps,
}, (t) => [
  uniqueIndex("arena_player_arena_user_idx").on(t.arenaId, t.userId),
  index("arena_player_arena_id_idx").on(t.arenaId),
]);

/** A player's final result in a finished CS2 arena, written once at finish; leaderboards are built from it. */
export const arenaResults = pgTable("arena_result", {
  id: uuid("id").primaryKey().defaultRandom(),
  arenaId: uuid("arena_id")
    .notNull()
    .references(() => arenas.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  competitionId: uuid("competition_id")
    .notNull()
    .references(() => cs2Competitions.id, { onDelete: "restrict" }),
  score: integer("score").notNull(),
  /** Place in the arena by points only: equal points share a place and the next one skips (1, 1, 3). */
  rank: integer("rank").notNull(),
  won: boolean("won").notNull(),
  /** Settled rounds played, up to and including the elimination round; voided rounds don't count. */
  roundsPlayed: integer("rounds_played").notNull(),
  playersCount: integer("players_count").notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
  ...timestamps,
}, (t) => [
  uniqueIndex("arena_result_arena_user_idx").on(t.arenaId, t.userId),
  index("arena_result_competition_id_idx").on(t.competitionId),
  check("arena_result_score_check", sql`${t.score} >= 0`),
  check("arena_result_rank_check", sql`${t.rank} >= 1`),
  check("arena_result_rounds_played_check", sql`${t.roundsPlayed} >= 0`),
  check("arena_result_players_count_check", sql`${t.playersCount} >= 1`),
]);

/** A player leaderboard over the competitions an admin picked. At most one is current; a closed one never reopens. */
export const leaderboardScopes = pgTable("leaderboard_scope", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  status: leaderboardScopeStatusEnum("status").notNull().default("open"),
  isCurrent: boolean("is_current").notNull().default(false),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  /** Set when the scope closed through finalize: its prizes and marks are locked and claims exist. */
  finalizedAt: timestamp("finalized_at", { withTimezone: true }),
  ...timestamps,
}, (t) => [
  uniqueIndex("leaderboard_scope_one_current_idx").on(t.isCurrent).where(sql`${t.isCurrent}`),
  check("leaderboard_scope_name_not_blank", sql`btrim(${t.name}) <> ''`),
  check("leaderboard_scope_closed_check", sql`(${t.status} = 'closed') = (${t.closedAt} is not null) and not (${t.status} = 'closed' and ${t.isCurrent})`),
  check("leaderboard_scope_finalized_check", sql`${t.finalizedAt} is null or ${t.status} = 'closed'`),
]);

export const leaderboardScopeCompetitions = pgTable("leaderboard_scope_competition", {
  scopeId: uuid("scope_id")
    .notNull()
    .references(() => leaderboardScopes.id, { onDelete: "cascade" }),
  competitionId: uuid("competition_id")
    .notNull()
    .references(() => cs2Competitions.id, { onDelete: "restrict" }),
  ...timestamps,
}, (t) => [
  primaryKey({ columns: [t.scopeId, t.competitionId], name: "leaderboard_scope_competition_pk" }),
]);

/** A scope's skin prize for one place; the image is linked from a CDN, not uploaded. */
export const leaderboardPrizes = pgTable("leaderboard_prize", {
  scopeId: uuid("scope_id")
    .notNull()
    .references(() => leaderboardScopes.id, { onDelete: "cascade" }),
  place: integer("place").notNull(),
  imageUrl: text("image_url").notNull(),
  ...timestamps,
}, (t) => [
  primaryKey({ columns: [t.scopeId, t.place], name: "leaderboard_prize_pk" }),
  check("leaderboard_prize_place_positive", sql`${t.place} >= 1`),
  check("leaderboard_prize_image_url_https", sql`${t.imageUrl} like 'https://%'`),
]);

/** An admin's applied verdict on a player in a scope; only `disqualified` carries a reason. */
export const leaderboardMarks = pgTable("leaderboard_mark", {
  scopeId: uuid("scope_id")
    .notNull()
    .references(() => leaderboardScopes.id, { onDelete: "cascade" }),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  status: leaderboardMarkStatusEnum("status").notNull(),
  reason: text("reason"),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
  ...timestamps,
}, (t) => [
  primaryKey({ columns: [t.scopeId, t.userId], name: "leaderboard_mark_pk" }),
  check("leaderboard_mark_reason_check", sql`(${t.status} = 'disqualified') = (${t.reason} is not null) and char_length(${t.reason}) <= 280`),
]);

/** A staged mark change, seen only in the admin app until the scope's drafts are applied together. */
export const leaderboardMarkDrafts = pgTable("leaderboard_mark_draft", {
  scopeId: uuid("scope_id")
    .notNull()
    .references(() => leaderboardScopes.id, { onDelete: "cascade" }),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  action: leaderboardMarkActionEnum("action").notNull(),
  reason: text("reason"),
  actorLogin: text("actor_login").notNull(),
  ...timestamps,
}, (t) => [
  primaryKey({ columns: [t.scopeId, t.userId], name: "leaderboard_mark_draft_pk" }),
  check("leaderboard_mark_draft_reason_check", sql`(${t.action} = 'disqualify') = (${t.reason} is not null) and char_length(${t.reason}) <= 280`),
]);

/** A winner's prize in a finalized scope: one per place, one per player. */
export const leaderboardPrizeClaims = pgTable("leaderboard_prize_claim", {
  scopeId: uuid("scope_id")
    .notNull()
    .references(() => leaderboardScopes.id, { onDelete: "cascade" }),
  place: integer("place").notNull(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  tradeUrl: text("trade_url"),
  tradeUrlUpdatedAt: timestamp("trade_url_updated_at", { withTimezone: true }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  tradeUrlErasedAt: timestamp("trade_url_erased_at", { withTimezone: true }),
  ...timestamps,
}, (t) => [
  primaryKey({ columns: [t.scopeId, t.place], name: "leaderboard_prize_claim_pk" }),
  uniqueIndex("leaderboard_prize_claim_scope_user_idx").on(t.scopeId, t.userId),
  // The winner's Steam trade offer link; the admin app opens it, so nothing else is ever stored.
  check("leaderboard_prize_claim_trade_url_check", sql`${t.tradeUrl} is null or ${t.tradeUrl} like 'https://steamcommunity.com/tradeoffer/new/?%'`),
]);

/** A scope's ranked rows, rebuilt in full by each recompute. */
export const leaderboardEntries = pgTable("leaderboard_entry", {
  scopeId: uuid("scope_id")
    .notNull()
    .references(() => leaderboardScopes.id, { onDelete: "cascade" }),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  rank: integer("rank").notNull(),
  points: integer("points").notNull(),
  arenasPlayed: integer("arenas_played").notNull(),
  wins: integer("wins").notNull(),
  secondPlaces: integer("second_places").notNull(),
  roundsPlayed: integer("rounds_played").notNull(),
  totalScore: integer("total_score").notNull(),
  totalPayoutLamports: bigint("total_payout_lamports", { mode: "number" }).notNull(),
  /** Its rank is virtual: real players are ranked without it. */
  disqualified: boolean("disqualified").notNull().default(false),
  computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.scopeId, t.userId], name: "leaderboard_entry_pk" }),
  index("leaderboard_entry_scope_rank_idx").on(t.scopeId, t.rank),
]);

export const predictions = pgTable("prediction", {
  id: uuid("id").primaryKey().defaultRandom(),
  roundId: uuid("round_id")
    .notNull()
    .references(() => predictionRounds.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  answer: answerEnum("answer").notNull(),
  answeredAt: timestamp("answered_at", { withTimezone: true }).notNull(),
  // Persist receipt time as the reconnect tie-break authority.
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  result: predictionResultEnum("result"),
  ...timestamps,
}, (t) => [
  uniqueIndex("prediction_round_user_idx").on(t.roundId, t.userId),
  index("prediction_round_id_idx").on(t.roundId),
]);

export const liveEvents = pgTable("live_event", {
  id: uuid("id").primaryKey().defaultRandom(),
  matchId: uuid("match_id")
    .notNull()
    .references(() => matches.id),
  eventType: targetEventTypeEnum("event_type").notNull(),
  team: teamSideEnum("team").notNull(),
  matchMinute: integer("match_minute").notNull(),
  timestamp: timestamp("timestamp", { withTimezone: true }).notNull(),
  confirmed: boolean("confirmed").notNull(),
  rawPayload: jsonb("raw_payload"),
  ...timestamps,
}, (t) => [
  index("live_event_match_minute_idx").on(t.matchId, t.matchMinute),
]);

export const payouts = pgTable("payout", {
  id: uuid("id").primaryKey().defaultRandom(),
  arenaId: uuid("arena_id")
    .notNull()
    .references(() => arenas.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  amountLamports: bigint("amount_lamports", { mode: "number" }).notNull(),
  txSignature: text("tx_signature"),
  failureReason: text("failure_reason"),
  status: payoutStatusEnum("status").notNull(),
  ...timestamps,
}, (t) => [
  index("payout_arena_id_idx").on(t.arenaId),
]);

export const payoutPlans = pgTable("payout_plan", {
  arenaId: uuid("arena_id").primaryKey().references(() => arenas.id, { onDelete: "cascade" }),
  onchainArenaId: bigint("onchain_arena_id", { mode: "number" }).notNull().unique(),
  winnerIds: jsonb("winner_ids").$type<string[]>().notNull(),
  recipients: jsonb("recipients").$type<{ userId: string; wallet: string }[]>(),
  shareLamports: text("share_lamports"),
  state: text("state").$type<"queued" | "paying" | "blocked" | "done">().notNull().default("queued"),
  issue: text("issue"),
  paidCount: integer("paid_count").notNull().default(0),
  ...timestamps,
});

export const payoutAttempts = pgTable("payout_attempt", {
  signature: text("signature").primaryKey(),
  arenaId: uuid("arena_id").notNull().references(() => payoutPlans.arenaId, { onDelete: "cascade" }),
  step: text("step").$type<"start" | "pay" | "close">().notNull(),
  from: integer("from_index").notNull(),
  count: integer("winner_count").notNull(),
  raw: text("raw").notNull(),
  lastValidBlockHeight: bigint("last_valid_block_height", { mode: "number" }).notNull(),
  ...timestamps,
}, (t) => [index("payout_attempt_step_idx").on(t.arenaId, t.step, t.from)]);

// Commit an immutable audit record with each destructive reset.
export const replayResetAudits = pgTable("demo_reset_audit", {
  id: uuid("id").primaryKey().defaultRandom(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
  fixtureId: integer("fixture_id").notNull(),
  database: text("database").notNull(),
  outcome: text("outcome").$type<"reset" | "nothing_to_reset">().notNull(),
  arenas: jsonb("arenas")
    .$type<
      Array<{
        id: string;
        status: string;
        onchainArenaId: number | null;
        escrowAccount: string;
      }>
    >()
    .notNull(),
}, (t) => [
  index("demo_reset_audit_fixture_id_idx").on(t.fixtureId),
]);

/** Operator switches, flipped over SQL without a restart. */
export const settings = pgTable("settings", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  enabled: boolean("enabled").notNull().default(true),
  value: text("value"),
  ...timestamps,
});

export const operatorAudits = pgTable("operator_audit", {
  id: uuid("id").primaryKey().defaultRandom(),
  actorId: text("actor_id").notNull(),
  actorLogin: text("actor_login").notNull(),
  action: text("action").$type<AdminMutationCommand["type"]>().notNull(),
  targetId: text("target_id"),
  result: text("result").$type<OperatorAuditResult>().notNull(),
  requestId: uuid("request_id").notNull(),
  details: jsonb("details").$type<OperatorAuditDetails>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (t) => [
  index("operator_audit_created_at_id_idx").on(t.createdAt, t.id),
  index("operator_audit_actor_created_at_id_idx").on(t.actorId, t.createdAt, t.id),
]);
