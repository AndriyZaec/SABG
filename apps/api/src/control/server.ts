import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { NextFunction, Request, Response } from "express";
import express from "express";
import { z } from "zod";
import { LEADERBOARD_MARK_ACTIONS, MAX_AUTOPLAYERS_PER_ARENA } from "@arena/contracts";
import { logger } from "../gateway/logger.js";
import { autoplayerPolicySchema } from "../cs2/autoplayer-policy.js";
import type { OperatorControlService, OperatorIdentity } from "./service.js";

const GridIdSchema = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/u);
const WalletSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u);
const ScopeNameSchema = z.string().trim().min(1).max(80);
// Blank means no search.
const LeaderboardQuerySchema = z.string().trim().max(80).optional();
const PrizePlaceSchema = z.number().int().min(1).max(100);
const MarkReasonSchema = z.string().trim().min(1).max(280);
const PrizeImageUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => URL.canParse(value) && new URL(value).protocol === "https:", "Prize image must be an https URL")
  // Stored normalized, so the database's https check matches whatever case the scheme was typed in.
  .transform((value) => new URL(value).href);
const MutationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("autopilot.set"), enabled: z.boolean() }),
  z.object({ type: z.literal("autoplayers.count.set"), count: z.number().int().min(0).max(MAX_AUTOPLAYERS_PER_ARENA) }),
  z.object({ type: z.literal("autoplayers.policy.set"), policy: autoplayerPolicySchema }),
  z.object({ type: z.literal("autoplayers.create") }),
  z.object({ type: z.literal("autoplayers.name.set"), walletAddress: WalletSchema, name: z.string().trim().min(1).max(40).nullable() }),
  z.object({ type: z.literal("autoplayers.enabled.set"), walletAddress: WalletSchema, enabled: z.boolean() }),
  z.object({ type: z.literal("autoplayers.withdraw"), walletAddress: WalletSchema, quoteId: z.string().uuid(), treasuryAddress: WalletSchema,
    lamports: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), feeLamports: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }),
  z.object({ type: z.literal("autoplayers.withdraw.retry"), walletAddress: WalletSchema, quoteId: z.string().uuid() }),
  z.object({ type: z.literal("series.priority.set"), gridSeriesId: GridIdSchema, priority: z.boolean() }),
  z.object({ type: z.literal("series.stream.set"), gridSeriesId: GridIdSchema, streamUrl: z.string().max(500).nullable() }),
  z.object({ type: z.literal("tournament.stream.set"), gridTournamentId: GridIdSchema, streamUrl: z.string().max(500).nullable() }),
  z.object({ type: z.literal("series.skip.request"), gridSeriesId: GridIdSchema }),
  z.object({ type: z.literal("tournament.publish"), gridTournamentId: GridIdSchema, gridSeriesId: GridIdSchema }),
  z.object({ type: z.literal("leaderboard.scope.create"), name: ScopeNameSchema }),
  z.object({ type: z.literal("leaderboard.scope.rename"), scopeId: z.string().uuid(), name: ScopeNameSchema }),
  z.object({ type: z.literal("leaderboard.scope.current.set"), scopeId: z.string().uuid() }),
  z.object({ type: z.literal("leaderboard.scope.close"), scopeId: z.string().uuid() }),
  z.object({ type: z.literal("leaderboard.competition.add"), scopeId: z.string().uuid(), competitionId: z.string().uuid() }),
  z.object({ type: z.literal("leaderboard.competition.remove"), scopeId: z.string().uuid(), competitionId: z.string().uuid() }),
  z.object({ type: z.literal("leaderboard.recompute") }),
  z.object({ type: z.literal("leaderboard.prize.set"), scopeId: z.string().uuid(), place: PrizePlaceSchema, imageUrl: PrizeImageUrlSchema }),
  z.object({ type: z.literal("leaderboard.prize.remove"), scopeId: z.string().uuid(), place: PrizePlaceSchema }),
  z.object({ type: z.literal("leaderboard.prize.sent"), scopeId: z.string().uuid(), place: PrizePlaceSchema }),
  z.object({
    type: z.literal("leaderboard.mark.draft.set"),
    scopeId: z.string().uuid(),
    userId: z.string().uuid(),
    action: z.enum(LEADERBOARD_MARK_ACTIONS),
    reason: MarkReasonSchema.optional(),
  }),
  z.object({ type: z.literal("leaderboard.mark.draft.remove"), scopeId: z.string().uuid(), userId: z.string().uuid() }),
  z.object({ type: z.literal("leaderboard.marks.apply"), scopeId: z.string().uuid() }),
]);
const ActorIdSchema = z.string().trim().min(1).max(100);
const ActorLoginSchema = z.string().trim().min(1).max(100);
const AuditCursorSchema = z.tuple([z.string().datetime(), z.string().uuid()]);

function tokensMatch(supplied: string | undefined, expected: string): boolean {
  if (supplied === undefined || !supplied.startsWith("Bearer ")) return false;
  const suppliedHash = createHash("sha256").update(supplied.slice(7)).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(suppliedHash, expectedHash);
}

function actorFrom(request: Request): OperatorIdentity | undefined {
  const id = ActorIdSchema.safeParse(request.get("x-operator-id"));
  const login = ActorLoginSchema.safeParse(request.get("x-operator-login"));
  return id.success && login.success ? { id: id.data, login: login.data } : undefined;
}

function auditCursor(value: unknown): { createdAt: Date; id: string } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("Invalid audit cursor");
  try {
    const parsed = AuditCursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    return { createdAt: new Date(parsed[0]), id: parsed[1] };
  } catch {
    throw new Error("Invalid audit cursor");
  }
}

export function createOperatorControlServer(options: {
  machineToken: string;
  service: OperatorControlService;
}): HttpServer {
  const app = express();
  app.disable("x-powered-by");
  app.use((request, response, next) => {
    response.setHeader("cache-control", "no-store");
    if (!tokensMatch(request.get("authorization"), options.machineToken)) {
      response.status(401).json({ error: "unauthorized", message: "Valid machine token required" });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "16kb" }));

  app.get("/status", async (_request, response) => {
    response.json(await options.service.status());
  });
  app.get("/overview-stats", async (_request, response) => {
    response.json(await options.service.overviewStats());
  });
  app.get("/catalog", async (_request, response) => {
    response.json(await options.service.catalog());
  });
  app.get("/autoplayers", async (_request, response) => {
    response.json(await options.service.autoplayers());
  });
  app.get("/autoplayers/:walletAddress/withdrawal", async (request, response) => {
    const wallet = WalletSchema.safeParse(request.params.walletAddress);
    if (!wallet.success) {
      response.status(400).json({ error: "bad_request", message: "Wallet address is invalid" });
      return;
    }
    response.json(await options.service.autoplayerWithdrawal(wallet.data, request.query.fresh === "true"));
  });
  app.get("/leaderboard", async (request, response) => {
    const query = LeaderboardQuerySchema.safeParse(request.query.q);
    if (!query.success) {
      response.status(400).json({ error: "bad_request", message: "Leaderboard search is invalid" });
      return;
    }
    response.json(await options.service.leaderboard(query.data === "" ? undefined : query.data));
  });
  app.get("/discovery", async (_request, response) => {
    response.json(await options.service.discover());
  });
  app.get("/series/:gridSeriesId", async (request, response) => {
    const parsed = GridIdSchema.safeParse(request.params.gridSeriesId);
    if (!parsed.success) {
      response.status(400).json({ error: "bad_request", message: "GRID Series ID is invalid" });
      return;
    }
    response.json(await options.service.inspect(parsed.data));
  });
  app.get("/audit", async (request, response) => {
    try {
      const actorId = request.query.actorId;
      const from = request.query.from;
      const to = request.query.to;
      const parsedActor = actorId === undefined ? undefined : ActorIdSchema.parse(actorId);
      const parsedFrom = from === undefined ? undefined : new Date(z.string().datetime().parse(from));
      const parsedTo = to === undefined ? undefined : new Date(z.string().datetime().parse(to));
      response.json(await options.service.audits({
        ...(parsedActor !== undefined ? { actorId: parsedActor } : {}),
        ...(parsedFrom !== undefined ? { from: parsedFrom } : {}),
        ...(parsedTo !== undefined ? { to: parsedTo } : {}),
        ...(request.query.cursor !== undefined ? { cursor: auditCursor(request.query.cursor)! } : {}),
      }));
    } catch {
      response.status(400).json({ error: "bad_request", message: "Audit filters are invalid" });
    }
  });
  app.post("/mutations", async (request, response) => {
    const command = MutationSchema.safeParse(request.body);
    const actor = actorFrom(request);
    const suppliedRequestId = request.get("x-request-id");
    const requestId = suppliedRequestId === undefined ? randomUUID() : z.string().uuid().safeParse(suppliedRequestId).data;
    if (!command.success || actor === undefined || requestId === undefined) {
      response.status(400).json({ error: "bad_request", message: "Mutation request is invalid" });
      return;
    }
    response.setHeader("x-request-id", requestId);
    const execution = await options.service.mutate(command.data, actor, requestId);
    response.status(execution.conflict === true ? 409 : 200).json(execution.result);
  });

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    logger.error({ err: error }, "operator control request failed");
    response.status(500).json({ error: "internal_error", message: "Control request failed" });
  });

  return createServer(app);
}
