import type {
  AdminCatalogResponse,
  AdminControlStatus,
  AdminLeaderboardResponse,
  AdminLeaderboardWinner,
  AdminMutationCommand,
  AdminMutationResult,
  AutoplayerPolicy,
  Cs2OperatorDiscoveryPayload,
  OperatorAuditDetails,
  OperatorAuditPage,
  Uuid,
} from "@arena/contracts";
import { normalizeCs2StreamUrl } from "@arena/contracts";
import { activateCs2Series } from "../cs2/operator-activate.js";
import { buildOperatorDiscoveryPayload, operatorDiscoveryWindow } from "../cs2/operator-discovery.js";
import { GridCentralDataClient } from "../cs2/central-data-client.js";
import { tryAcquireOperatorMutationLock, type ReleaseDatabaseLock } from "../db/client.js";
import { cs2CatalogRepository } from "../db/repositories/cs2-catalog.repository.js";
import { operatorAuditRepository, type AppendOperatorAudit } from "../db/repositories/operator-audit.repository.js";
import { readAutoplayerStats } from "../cs2/opponent-stats.js";
import { readAutoplayerBalances } from "../cs2/autoplayer-balances.js";
import { createAutoplayerWallet, openAutoplayerWallet, readAutoplayerWrappingKey } from "../cs2/autoplayer-vault.js";
import { autoplayerRepository } from "../db/repositories/autoplayer.repository.js";
import { autoplayersWithdrawalQuote, withdrawAutoplayer } from "../cs2/autoplayer-withdrawal.js";
import { leaderboardRepository, type PrizeClaimView } from "../db/repositories/leaderboard.repository.js";
import { operatorControlRepository } from "../db/repositories/operator-control.repository.js";
import { endScope, recomputeScope } from "../leaderboard/recompute.js";
import { assignPrizePlaces } from "../leaderboard/player-ranking.js";
import {
  CS2_AUTOPILOT_SETTING,
  CS2_AUTOPLAYERS_PER_ARENA_SETTING,
  settingsRepository,
} from "../db/repositories/settings.repository.js";

export interface OperatorIdentity {
  id: string;
  login: string;
}

export interface OperatorMutationExecution {
  result: AdminMutationResult;
  conflict?: boolean;
}

const ADMIN_LEADERBOARD_TOP = 100;
// Another operator switched or closed the current scope between this request's read and its write.
const CURRENT_SCOPE_CHANGED = "Current scope changed; reload and try again";
const DRAFTS_PENDING = "Apply or remove the staged mark changes first";

export type LeaderboardControl = Pick<
  typeof leaderboardRepository,
  | "listScopes"
  | "findScope"
  | "findCurrent"
  | "createScope"
  | "renameScope"
  | "setCurrent"
  | "addCompetition"
  | "removeCompetition"
  | "competitionExists"
  | "listAdminCompetitions"
  | "listScopeCompetitionSummaries"
  | "topEntries"
  | "listPrizes"
  | "listAllPrizes"
  | "setPrize"
  | "removePrize"
  | "userExists"
  | "listMarks"
  | "listMarkDrafts"
  | "setMarkDraft"
  | "removeMarkDraft"
  | "applyMarkDrafts"
  | "listPrizeClaims"
  | "markPrizeSent"
> & { recomputeScope: typeof recomputeScope; endScope: typeof endScope };

export interface OperatorControlDependencies {
  getActiveTournamentId(): Promise<string | undefined>;
  setActiveTournamentId(gridTournamentId: string): Promise<void>;
  isAutopilotEnabled(): Promise<boolean>;
  setAutopilotEnabled(enabled: boolean): Promise<void>;
  getAutoplayerPolicy(): Promise<AutoplayerPolicy>;
  setAutoplayerPolicy(policy: AutoplayerPolicy): Promise<void>;
  readRuntimeState(): Promise<{ runningSeriesIds: string[]; unfinishedArenaCount: number }>;
  hasRunner(): boolean;
  runWhileIdle<T>(task: () => Promise<T>): Promise<{ kind: "busy" } | { kind: "completed"; value: T }>;
  listCatalog(runningSeriesId?: Uuid): ReturnType<typeof cs2CatalogRepository.listAdmin>;
  getRunningSeriesId(): Uuid | undefined;
  findSeries: typeof operatorControlRepository.findSeries;
  setSeriesPriority: typeof operatorControlRepository.setSeriesPriority;
  setSeriesStream: typeof operatorControlRepository.setSeriesStream;
  requestSeriesSkip: typeof operatorControlRepository.requestSeriesSkip;
  hasPaidEntry: typeof operatorControlRepository.hasPaidEntry;
  acquirePublishLock(): Promise<ReleaseDatabaseLock | undefined>;
  appendAudit(input: AppendOperatorAudit): Promise<unknown>;
  listAudits: typeof operatorAuditRepository.list;
  discover(): Promise<Cs2OperatorDiscoveryPayload>;
  inspect(gridSeriesId: string): Promise<Cs2OperatorDiscoveryPayload>;
  activate(gridSeriesId: string, expectedTournamentId: string): ReturnType<typeof activateCs2Series>;
  leaderboard: LeaderboardControl;
  /** False while the recompute queue isn't running yet. */
  queueLeaderboardRecompute(): boolean;
}

function toAdminWinner(claim: PrizeClaimView): AdminLeaderboardWinner {
  return {
    place: claim.place,
    userId: claim.userId,
    username: claim.username,
    walletAddress: claim.walletAddress,
    imageUrl: claim.imageUrl,
    ...(claim.tradeUrl !== null ? { tradeUrl: claim.tradeUrl } : {}),
    ...(claim.tradeUrlUpdatedAt !== null ? { tradeUrlUpdatedAt: claim.tradeUrlUpdatedAt.toISOString() } : {}),
    ...(claim.sentAt !== null ? { sentAt: claim.sentAt.toISOString() } : {}),
    ...(claim.tradeUrlErasedAt !== null ? { tradeUrlErasedAt: claim.tradeUrlErasedAt.toISOString() } : {}),
  };
}

export interface OperatorAuditQuery {
  actorId?: string;
  from?: Date;
  to?: Date;
  cursor?: { createdAt: Date; id: string };
}

const targetIdFor = (command: AdminMutationCommand): string | undefined => {
  switch (command.type) {
    case "autopilot.set":
      return CS2_AUTOPILOT_SETTING;
    case "autoplayers.count.set":
    case "autoplayers.policy.set":
      return CS2_AUTOPLAYERS_PER_ARENA_SETTING;
    case "autoplayers.name.set":
    case "autoplayers.enabled.set":
    case "autoplayers.withdraw":
    case "autoplayers.withdraw.retry":
      return command.walletAddress;
    case "autoplayers.create":
      return undefined;
    case "tournament.stream.set":
    case "tournament.publish":
      return command.gridTournamentId;
    case "series.priority.set":
    case "series.stream.set":
    case "series.skip.request":
      return command.gridSeriesId;
    case "leaderboard.scope.create":
    case "leaderboard.recompute":
      return undefined;
    case "leaderboard.scope.rename":
    case "leaderboard.scope.current.set":
    case "leaderboard.competition.add":
    case "leaderboard.competition.remove":
    case "leaderboard.prize.set":
    case "leaderboard.prize.remove":
    case "leaderboard.marks.apply":
    case "leaderboard.scope.close":
      return command.scopeId;
    case "leaderboard.mark.draft.set":
    case "leaderboard.mark.draft.remove":
      return `${command.scopeId}:${command.userId}`;
    case "leaderboard.prize.sent":
      return `${command.scopeId}:${command.place}`;
  }
};

function createDefaultDependencies(
  getRunningSeriesId: () => Uuid | undefined,
  hasRunner: () => boolean,
  runWhileIdle: OperatorControlDependencies["runWhileIdle"],
  now: () => Date,
  queueLeaderboardRecompute: () => boolean,
): OperatorControlDependencies {
  const gridClient = new GridCentralDataClient();
  return {
    getActiveTournamentId: () => settingsRepository.getActiveCs2TournamentId(),
    setActiveTournamentId: (id) => settingsRepository.setActiveCs2TournamentId(id),
    isAutopilotEnabled: () => settingsRepository.isEnabled(CS2_AUTOPILOT_SETTING),
    setAutopilotEnabled: (enabled) => settingsRepository.setEnabled(CS2_AUTOPILOT_SETTING, enabled),
    getAutoplayerPolicy: () => settingsRepository.getCs2AutoplayerPolicy(),
    setAutoplayerPolicy: (policy) => settingsRepository.setCs2AutoplayerPolicy(policy),
    readRuntimeState: () => operatorControlRepository.readRuntimeState(),
    hasRunner,
    runWhileIdle,
    listCatalog: (runningSeriesId) => cs2CatalogRepository.listAdmin({ runningSeriesId }),
    getRunningSeriesId,
    findSeries: (id) => operatorControlRepository.findSeries(id),
    setSeriesPriority: (id, priority) => operatorControlRepository.setSeriesPriority(id, priority),
    setSeriesStream: (id, streamUrl) => operatorControlRepository.setSeriesStream(id, streamUrl),
    requestSeriesSkip: (id) => operatorControlRepository.requestSeriesSkip(id),
    hasPaidEntry: (id) => operatorControlRepository.hasPaidEntry(id),
    acquirePublishLock: tryAcquireOperatorMutationLock,
    appendAudit: (input) => operatorAuditRepository.append(input),
    listAudits: (input) => operatorAuditRepository.list(input),
    discover: async () => {
      const current = now();
      const configuredWindow = operatorDiscoveryWindow(current);
      const window = { from: current, to: configuredWindow.to };
      return buildOperatorDiscoveryPayload(window, await gridClient.discoverSeriesPage(window));
    },
    inspect: async (gridSeriesId) => {
      const window = operatorDiscoveryWindow(now());
      const found = await gridClient.fetchSeriesById(gridSeriesId);
      return buildOperatorDiscoveryPayload(window, found === undefined ? [] : [found]);
    },
    activate: (gridSeriesId, expectedTournamentId) => activateCs2Series(gridSeriesId, { expectedTournamentId }),
    leaderboard: { ...leaderboardRepository, recomputeScope, endScope },
    queueLeaderboardRecompute,
  };
}

export class OperatorControlService {
  private discoveryCache: { expiresAt: number; payload: Cs2OperatorDiscoveryPayload } | undefined;
  private discoveryRequest: Promise<Cs2OperatorDiscoveryPayload> | undefined;

  constructor(
    private readonly deps: OperatorControlDependencies,
    private readonly revision: string,
    private readonly now: () => Date = () => new Date(),
    private readonly discoveryTtlMs = 60_000,
  ) {}

  async status(): Promise<AdminControlStatus> {
    const [activeTournamentId, autopilotEnabled, runtime] = await Promise.all([
      this.deps.getActiveTournamentId(),
      this.deps.isAutopilotEnabled(),
      this.deps.readRuntimeState(),
    ]);
    return {
      generatedAt: this.now().toISOString(),
      revision: this.revision,
      appHealth: "healthy",
      ...(activeTournamentId !== undefined ? { activeTournamentId } : {}),
      autopilotEnabled,
      ...runtime,
    };
  }

  overviewStats() {
    return operatorControlRepository.readOverviewStats();
  }

  async catalog(): Promise<AdminCatalogResponse> {
    const [activeTournamentId, series] = await Promise.all([
      this.deps.getActiveTournamentId(),
      this.deps.listCatalog(this.deps.getRunningSeriesId()),
    ]);
    const eventStreamUrl = activeTournamentId === undefined ? undefined
      : (await operatorControlRepository.findTournamentStream(activeTournamentId))?.streamUrl;
    return { ...(activeTournamentId !== undefined ? { activeTournamentId } : {}), ...(eventStreamUrl != null ? { eventStreamUrl } : {}), series };
  }

  async autoplayers() {
    const [policy, stats, registry] = await Promise.all([this.deps.getAutoplayerPolicy(), readAutoplayerStats(), autoplayerRepository.list()]);
    const key = readAutoplayerWrappingKey();
    const canCreate = key !== undefined;
    key?.fill(0);
    const balances = await readAutoplayerBalances(registry.map(({ walletAddress }) => walletAddress));
    return { policy, ...stats, canCreate, registry: registry.map((wallet) => ({
      ...wallet, balanceLamports: balances.get(wallet.walletAddress) ?? null,
    })) };
  }

  autoplayerWithdrawal(walletAddress: string, fresh: boolean) {
    return autoplayersWithdrawalQuote(walletAddress, fresh);
  }

  async leaderboard(query?: string): Promise<AdminLeaderboardResponse> {
    const { leaderboard } = this.deps;
    const [[scopes, claims], competitions, summaries, prizes] = await Promise.all([
      leaderboard.listScopes().then(async (scopes) => [
        scopes,
        await leaderboard.listPrizeClaims(scopes.filter((scope) => scope.finalizedAt !== null).map((scope) => scope.id)),
      ] as const),
      leaderboard.listAdminCompetitions(query),
      leaderboard.listScopeCompetitionSummaries(),
      leaderboard.listAllPrizes(),
    ]);
    const current = scopes.find((scope) => scope.isCurrent);
    const [entries, marks, drafts] = current === undefined
      ? [[], [], []]
      : await Promise.all([
        leaderboard.topEntries(current.id, ADMIN_LEADERBOARD_TOP),
        leaderboard.listMarks(current.id),
        leaderboard.listMarkDrafts(current.id),
      ]);
    const computedAt = entries[0]?.computedAt;
    const prizePlaces = current === undefined
      ? new Map<Uuid, number>()
      : assignPrizePlaces(entries, prizes.filter((prize) => prize.scopeId === current.id).map((prize) => prize.place));
    return {
      scopes: scopes.map((scope) => {
        const summary = summaries.find((row) => row.scopeId === scope.id);
        return {
          id: scope.id,
          name: scope.name,
          status: scope.status,
          current: scope.isCurrent,
          ...(scope.closedAt !== null ? { closedAt: scope.closedAt.toISOString() } : {}),
          ...(scope.finalizedAt !== null ? { finalizedAt: scope.finalizedAt.toISOString() } : {}),
          competitionCount: summary?.competitionCount ?? 0,
          unfinishedCompetitions: summary?.unfinishedCompetitions ?? [],
          prizes: prizes.filter((prize) => prize.scopeId === scope.id).map(({ place, imageUrl }) => ({ place, imageUrl })),
          ...(scope.finalizedAt !== null
            ? { winners: claims.filter((claim) => claim.scopeId === scope.id).map(toAdminWinner) }
            : {}),
        };
      }),
      competitions: competitions.map(({ shortName, logoUrl, ...competition }) => ({
        ...competition,
        ...(shortName !== null ? { shortName } : {}),
        ...(logoUrl !== null ? { logoUrl } : {}),
      })),
      ...(current !== undefined
        ? {
            current: {
              scopeId: current.id,
              ...(computedAt !== undefined ? { computedAt: computedAt.toISOString() } : {}),
              entries: entries.map((entry) => {
                const prizePlace = prizePlaces.get(entry.userId);
                return {
                  userId: entry.userId,
                  username: entry.username,
                  rank: entry.rank,
                  points: entry.points,
                  wins: entry.wins,
                  secondPlaces: entry.secondPlaces,
                  roundsPlayed: entry.roundsPlayed,
                  arenasPlayed: entry.arenasPlayed,
                  totalPayoutLamports: entry.totalPayoutLamports,
                  disqualified: entry.disqualified,
                  ...(prizePlace !== undefined ? { prizePlace } : {}),
                };
              }),
              marks: marks.map((mark) => ({
                userId: mark.userId,
                status: mark.status,
                ...(mark.reason !== null ? { reason: mark.reason } : {}),
                appliedAt: mark.appliedAt.toISOString(),
              })),
              drafts: drafts.map((draft) => ({
                userId: draft.userId,
                action: draft.action,
                ...(draft.reason !== null ? { reason: draft.reason } : {}),
                actorLogin: draft.actorLogin,
                updatedAt: draft.updatedAt.toISOString(),
              })),
            },
          }
        : {}),
    };
  }

  async discover(): Promise<Cs2OperatorDiscoveryPayload> {
    const cached = this.discoveryCache;
    if (cached !== undefined && cached.expiresAt > this.now().getTime()) return cached.payload;
    if (this.discoveryRequest !== undefined) return this.discoveryRequest;
    this.discoveryRequest = this.deps.discover().then((payload) => {
      this.discoveryCache = { expiresAt: this.now().getTime() + this.discoveryTtlMs, payload };
      return payload;
    }).finally(() => {
      this.discoveryRequest = undefined;
    });
    return this.discoveryRequest;
  }

  inspect(gridSeriesId: string): Promise<Cs2OperatorDiscoveryPayload> {
    return this.deps.inspect(gridSeriesId);
  }

  async audits(query: OperatorAuditQuery): Promise<OperatorAuditPage> {
    const entries = await this.deps.listAudits({ ...query, limit: 50 });
    const last = entries.at(-1);
    return {
      entries,
      ...(entries.length === 50 && last !== undefined
        ? { nextCursor: Buffer.from(JSON.stringify([last.createdAt, last.id]), "utf8").toString("base64url") }
        : {}),
    };
  }

  async mutate(
    command: AdminMutationCommand,
    actor: OperatorIdentity,
    requestId: string,
  ): Promise<OperatorMutationExecution> {
    let release: ReleaseDatabaseLock | undefined;
    if (command.type === "tournament.publish") {
      release = await this.deps.acquirePublishLock();
      if (release === undefined) {
        const result = { status: "refused", reason: "Another tournament publication is running" } as const;
        await this.audit(command, actor, requestId, result.status, { reason: result.reason });
        return { result, conflict: true };
      }
    }

    try {
      let execution: { result: AdminMutationResult; details?: OperatorAuditDetails };
      try {
        execution = await this.execute(command, actor);
      } catch (error) {
        await this.audit(command, actor, requestId, "failed", { reason: "Command failed" });
        throw error;
      }
      await this.audit(command, actor, requestId, execution.result.status, execution.details);
      return { result: execution.result };
    } finally {
      await release?.();
    }
  }

  /**
   * Marks and the scope end act only on the current scope: it alone has a recomputed board to verify, and the
   * recompute marks queue covers only it. Switching away closes it, so a later write is refused as closed.
   */
  private async currentScopeRefusal(scopeId: Uuid): Promise<string | undefined> {
    const scope = await this.deps.leaderboard.findScope(scopeId);
    if (scope === undefined) return "Scope not found";
    if (scope.status !== "open") return "Scope is closed";
    if (!scope.isCurrent) return "Scope is not current";
    return undefined;
  }

  private async execute(command: AdminMutationCommand, actor: OperatorIdentity): Promise<{
    result: AdminMutationResult;
    details?: OperatorAuditDetails;
  }> {
    switch (command.type) {
      case "autopilot.set": {
        const before = await this.deps.isAutopilotEnabled();
        await this.deps.setAutopilotEnabled(command.enabled);
        return { result: { status: "succeeded" }, details: { before, after: command.enabled } };
      }
      case "autoplayers.count.set":
      case "autoplayers.policy.set": {
        const before = await this.deps.getAutoplayerPolicy();
        const after: AutoplayerPolicy = command.type === "autoplayers.policy.set" ? command.policy
          : command.count === 0 ? { mode: "off" } : { mode: "all_nonempty", count: command.count };
        await this.deps.setAutoplayerPolicy(after);
        return { result: { status: "succeeded" }, details: { before: JSON.stringify(before), after: JSON.stringify(after) } };
      }
      case "autoplayers.create": {
        const key = readAutoplayerWrappingKey();
        if (key === undefined) return this.refused("Autoplayer key storage is not configured");
        try {
          const wallet = createAutoplayerWallet(key);
          await autoplayerRepository.create(wallet);
          return { result: { status: "succeeded" }, details: { after: wallet.walletAddress } };
        } finally {
          key.fill(0);
        }
      }
      case "autoplayers.name.set": {
        const wallet = await autoplayerRepository.setName(command.walletAddress, command.name);
        if (wallet === undefined) return this.refused("Autoplayer not found");
        return { result: { status: "succeeded" }, details: { before: wallet.name, after: command.name } };
      }
      case "autoplayers.enabled.set": {
        const wallet = await autoplayerRepository.find(command.walletAddress);
        if (wallet === undefined) return this.refused("Autoplayer not found");
        if (command.enabled) {
          const key = readAutoplayerWrappingKey();
          if (key === undefined) return this.refused("Autoplayer key storage is not configured");
          try {
            openAutoplayerWallet(wallet.walletAddress, wallet.sealedSeed, key);
          } catch {
            return this.refused("Autoplayer key cannot be opened");
          } finally {
            key.fill(0);
          }
        }
        if (!await autoplayerRepository.setEnabled(wallet.walletAddress, command.enabled)) {
          return this.refused("Wait for the wallet’s pending withdrawal to finish");
        }
        return { result: { status: "succeeded" }, details: { before: wallet.enabled, after: command.enabled } };
      }
      case "autoplayers.withdraw":
      case "autoplayers.withdraw.retry": {
        const withdrawal = await withdrawAutoplayer(command);
        if (withdrawal.status === "blocked") return this.refused(withdrawal.reason);
        if (withdrawal.status === "ready") throw new Error("Withdrawal was not prepared");
        if (withdrawal.status === "failed" || withdrawal.status === "expired") {
          return { result: { status: "refused", reason: `Withdrawal ${withdrawal.status}` }, details: { after: withdrawal.signature } };
        }
        return { result: { status: withdrawal.status === "finalized" ? "succeeded" : "requested" }, details: { after: withdrawal.signature } };
      }
      case "series.priority.set": {
        const current = await this.deps.findSeries(command.gridSeriesId);
        if (current?.status !== "active") return this.refused("Series is not active");
        await this.deps.setSeriesPriority(command.gridSeriesId, command.priority);
        return { result: { status: "succeeded" }, details: { before: current.priority, after: command.priority } };
      }
      case "tournament.stream.set": {
        const current = await operatorControlRepository.findTournamentStream(command.gridTournamentId);
        if (current === undefined) return this.refused("Event not found");
        let streamUrl: string | null = null;
        if (command.streamUrl !== null) {
          try { streamUrl = normalizeCs2StreamUrl(command.streamUrl).url; }
          catch { return this.refused("Stream URL is invalid"); }
        }
        await operatorControlRepository.setTournamentStream(command.gridTournamentId, streamUrl);
        return { result: { status: "succeeded" }, details: { before: current.streamUrl, after: streamUrl } };
      }
      case "series.stream.set": {
        const current = await this.deps.findSeries(command.gridSeriesId);
        if (current?.status !== "active") return this.refused("Series is not active");
        let streamUrl: string | null = null;
        if (command.streamUrl !== null) {
          try {
            streamUrl = normalizeCs2StreamUrl(command.streamUrl).url;
          } catch (error) {
            return this.refused(error instanceof Error ? error.message : "Stream URL is invalid");
          }
        }
        await this.deps.setSeriesStream(command.gridSeriesId, streamUrl);
        return { result: { status: "succeeded" }, details: { before: current.streamUrl, after: streamUrl } };
      }
      case "series.skip.request": {
        const current = await this.deps.findSeries(command.gridSeriesId);
        if (current?.status !== "active") return this.refused("Series is not active");
        if (await this.deps.hasPaidEntry(command.gridSeriesId)) {
          return this.refused("Series has paid entries");
        }
        if (!await this.deps.requestSeriesSkip(command.gridSeriesId)) {
          return this.refused(await this.deps.hasPaidEntry(command.gridSeriesId)
            ? "Series has paid entries"
            : "Series is not active");
        }
        return { result: { status: "requested" }, details: { before: current.skipRequested, after: true } };
      }
      case "tournament.publish": {
        const publication = await this.deps.runWhileIdle(async () => {
          const beforeSync = await this.publicationBlocker();
          if (beforeSync !== undefined) return this.refused(beforeSync);
          const before = await this.deps.getActiveTournamentId() ?? null;
          await this.deps.activate(command.gridSeriesId, command.gridTournamentId);
          const afterSync = await this.publicationBlocker();
          if (afterSync !== undefined) return this.refused(afterSync);
          await this.deps.setActiveTournamentId(command.gridTournamentId);
          return { result: { status: "succeeded" } as const, details: { before, after: command.gridTournamentId } };
        });
        return publication.kind === "busy"
          ? this.refused("A CS2 Series is running; Skip it or wait for it to finish")
          : publication.value;
      }
      case "leaderboard.scope.create": {
        await this.deps.leaderboard.createScope(command.name);
        return { result: { status: "succeeded" }, details: { after: command.name } };
      }
      case "leaderboard.scope.rename": {
        const scope = await this.deps.leaderboard.findScope(command.scopeId);
        if (scope === undefined) return this.refused("Scope not found");
        await this.deps.leaderboard.renameScope(command.scopeId, command.name);
        return { result: { status: "succeeded" }, details: { before: scope.name, after: command.name } };
      }
      case "leaderboard.scope.current.set": {
        const scope = await this.deps.leaderboard.findScope(command.scopeId);
        if (scope === undefined) return this.refused("Scope not found");
        if (scope.status !== "open") return this.refused("Scope is closed");
        const previous = await this.deps.leaderboard.findCurrent();
        // The previous scope's final result, before it closes and stops being recomputed.
        if (previous !== undefined && previous.id !== scope.id) await this.deps.leaderboard.recomputeScope(previous.id);
        const switched = await this.deps.leaderboard.setCurrent(scope.id, previous?.id ?? null);
        if (switched === "closed") return this.refused("Scope is closed");
        if (switched === "current_changed") return this.refused(CURRENT_SCOPE_CHANGED);
        if (switched === "current_has_prizes") return this.refused("End the current scope first: it has prizes to award");
        if (switched === "current_has_drafts") return this.refused(DRAFTS_PENDING);
        return { result: { status: "succeeded" }, details: { before: previous?.id ?? null, after: scope.id } };
      }
      case "leaderboard.scope.close": {
        const refusal = await this.currentScopeRefusal(command.scopeId);
        if (refusal !== undefined) return this.refused(refusal);
        // Checks drafts and prizes, then runs the final recompute, all under the lock marks and prizes change under.
        const ended = await this.deps.leaderboard.endScope(command.scopeId);
        switch (ended.kind) {
          case "closed":
            return { result: { status: "succeeded" }, details: { before: command.scopeId, after: null } };
          case "finalized":
            return { result: { status: "succeeded" }, details: { before: command.scopeId, after: ended.claims } };
          case "current_changed":
            return this.refused(CURRENT_SCOPE_CHANGED);
          case "drafts_pending":
            return this.refused(DRAFTS_PENDING);
          case "unapproved":
            return this.refused(`Prize players need an approval: ${ended.usernames.join(", ")}`);
        }
      }
      case "leaderboard.recompute": {
        const current = await this.deps.leaderboard.findCurrent();
        if (current === undefined) return this.refused("No current scope");
        if (!this.deps.queueLeaderboardRecompute()) return this.refused("Recompute queue is not running");
        return { result: { status: "requested" }, details: { after: current.id } };
      }
      case "leaderboard.competition.add":
      case "leaderboard.competition.remove": {
        const scope = await this.deps.leaderboard.findScope(command.scopeId);
        if (scope === undefined) return this.refused("Scope not found");
        if (scope.status !== "open") return this.refused("Scope is closed");
        if (!await this.deps.leaderboard.competitionExists(command.competitionId)) return this.refused("Competition not found");
        const adding = command.type === "leaderboard.competition.add";
        const changed = adding
          ? await this.deps.leaderboard.addCompetition(command.scopeId, command.competitionId)
          : await this.deps.leaderboard.removeCompetition(command.scopeId, command.competitionId);
        if (!changed) return this.refused("Scope is closed");
        return {
          result: { status: "succeeded" },
          details: adding ? { after: command.competitionId } : { before: command.competitionId, after: null },
        };
      }
      case "leaderboard.prize.set":
      case "leaderboard.prize.remove": {
        const scope = await this.deps.leaderboard.findScope(command.scopeId);
        if (scope === undefined) return this.refused("Scope not found");
        if (scope.status !== "open") return this.refused("Scope is closed");
        const before = (await this.deps.leaderboard.listPrizes(command.scopeId)).find((prize) => prize.place === command.place)?.imageUrl ?? null;
        const setting = command.type === "leaderboard.prize.set";
        const changed = setting
          ? await this.deps.leaderboard.setPrize(command.scopeId, command.place, command.imageUrl)
          : await this.deps.leaderboard.removePrize(command.scopeId, command.place);
        if (!changed) return this.refused("Scope is closed");
        return { result: { status: "succeeded" }, details: { before, after: setting ? command.imageUrl : null } };
      }
      case "leaderboard.prize.sent": {
        // The trade URL is personal data: the audit records only the place and the date.
        const marked = await this.deps.leaderboard.markPrizeSent(command.scopeId, command.place);
        if (marked.kind === "not_found") return this.refused("Prize claim not found");
        if (marked.kind === "no_trade_url") return this.refused("Winner has not sent a trade URL yet");
        return {
          result: { status: "succeeded" },
          details: { before: marked.previous?.toISOString() ?? null, after: marked.sentAt.toISOString() },
        };
      }
      case "leaderboard.mark.draft.set":
      case "leaderboard.mark.draft.remove": {
        const refusal = await this.currentScopeRefusal(command.scopeId);
        if (refusal !== undefined) return this.refused(refusal);
        if (!await this.deps.leaderboard.userExists(command.userId)) return this.refused("Player not found");
        const before = (await this.deps.leaderboard.listMarkDrafts(command.scopeId)).find((draft) => draft.userId === command.userId)?.action ?? null;
        if (command.type === "leaderboard.mark.draft.remove") {
          if (!await this.deps.leaderboard.removeMarkDraft(command.scopeId, command.userId)) return this.refused("Scope is closed");
          return { result: { status: "succeeded" }, details: { before, after: null } };
        }
        const reason = command.reason ?? null;
        if (command.action === "disqualify" && reason === null) return this.refused("A disqualification needs a reason");
        if (command.action !== "disqualify" && reason !== null) return this.refused("Only a disqualification takes a reason");
        if (command.action === "clear" && !(await this.deps.leaderboard.listMarks(command.scopeId)).some((mark) => mark.userId === command.userId)) {
          return this.refused("No mark to clear");
        }
        if (!await this.deps.leaderboard.setMarkDraft(command.scopeId, command.userId, command.action, reason, actor.login)) {
          return this.refused("Scope is closed");
        }
        return { result: { status: "succeeded" }, details: { before, after: command.action } };
      }
      case "leaderboard.marks.apply": {
        const refusal = await this.currentScopeRefusal(command.scopeId);
        if (refusal !== undefined) return this.refused(refusal);
        if ((await this.deps.leaderboard.listMarkDrafts(command.scopeId)).length === 0) return this.refused("No changes to apply");
        // Doubles as the running check: a run it queues before the apply commits is harmless, and the one
        // queued after the apply reads the applied marks.
        if (!this.deps.queueLeaderboardRecompute()) return this.refused("Recompute queue is not running");
        const applied = await this.deps.leaderboard.applyMarkDrafts(command.scopeId);
        if (applied === false) return this.refused("Scope is closed");
        if (applied === 0) return this.refused("No changes to apply");
        this.deps.queueLeaderboardRecompute();
        return { result: { status: "succeeded" }, details: { after: applied } };
      }
    }
  }

  private refused(reason: string): { result: AdminMutationResult; details: OperatorAuditDetails } {
    return { result: { status: "refused", reason }, details: { reason } };
  }

  private async publicationBlocker(): Promise<string | undefined> {
    if (this.deps.hasRunner()) return "A CS2 Series is running; Skip it or wait for it to finish";
    const runtime = await this.deps.readRuntimeState();
    if (runtime.runningSeriesIds.length > 0) return "A CS2 Series is running; Skip it or wait for it to finish";
    if (runtime.unfinishedArenaCount > 0) return "An unfinished CS2 Arena exists; Skip it or wait for it to finish";
    return undefined;
  }

  private audit(
    command: AdminMutationCommand,
    actor: OperatorIdentity,
    requestId: string,
    result: AppendOperatorAudit["result"],
    details?: OperatorAuditDetails,
  ): Promise<unknown> {
    const targetId = targetIdFor(command);
    return this.deps.appendAudit({
      actorId: actor.id,
      actorLogin: actor.login,
      action: command.type,
      ...(targetId !== undefined ? { targetId } : {}),
      result,
      requestId,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export function createOperatorControlService(options: {
  revision?: string;
  getRunningSeriesId?: () => Uuid | undefined;
  hasRunner?: () => boolean;
  runWhileIdle?: OperatorControlDependencies["runWhileIdle"];
  queueLeaderboardRecompute?: () => boolean;
  now?: () => Date;
  dependencies?: OperatorControlDependencies;
} = {}): OperatorControlService {
  const now = options.now ?? (() => new Date());
  const getRunningSeriesId = options.getRunningSeriesId ?? (() => undefined);
  const hasRunner = options.hasRunner ?? (() => false);
  const runWhileIdle = options.runWhileIdle ?? (async (task) => ({ kind: "completed" as const, value: await task() }));
  const queueLeaderboardRecompute = options.queueLeaderboardRecompute ?? (() => false);
  return new OperatorControlService(
    options.dependencies ?? createDefaultDependencies(getRunningSeriesId, hasRunner, runWhileIdle, now, queueLeaderboardRecompute),
    options.revision ?? process.env["SABG_VCS_REF"] ?? "unknown",
    now,
  );
}
