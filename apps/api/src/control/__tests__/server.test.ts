import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperatorControlDependencies } from "../service.js";
import { OperatorControlService } from "../service.js";
import { createOperatorControlServer } from "../server.js";

const TOKEN = "test-machine-token-with-at-least-32-characters";

function fakeLeaderboard(): OperatorControlDependencies["leaderboard"] {
  return {
    listScopes: vi.fn().mockResolvedValue([]),
    findScope: vi.fn(),
    findCurrent: vi.fn(),
    createScope: vi.fn(),
    renameScope: vi.fn(),
    setCurrent: vi.fn(),
    addCompetition: vi.fn(),
    removeCompetition: vi.fn(),
    competitionExists: vi.fn(),
    listAdminCompetitions: vi.fn().mockResolvedValue([]),
    listScopeCompetitionSummaries: vi.fn().mockResolvedValue([]),
    topEntries: vi.fn().mockResolvedValue([]),
    listPrizes: vi.fn().mockResolvedValue([]),
    listAllPrizes: vi.fn().mockResolvedValue([]),
    setPrize: vi.fn(),
    removePrize: vi.fn(),
    userExists: vi.fn(),
    listMarks: vi.fn().mockResolvedValue([]),
    listMarkDrafts: vi.fn().mockResolvedValue([]),
    setMarkDraft: vi.fn(),
    removeMarkDraft: vi.fn(),
    applyMarkDrafts: vi.fn(),
    listPrizeClaims: vi.fn().mockResolvedValue([]),
    markPrizeSent: vi.fn(),
    recomputeScope: vi.fn(),
    endScope: vi.fn(),
  };
}

describe("operator control machine authentication", () => {
  let server: ReturnType<typeof createOperatorControlServer> | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
    server = undefined;
  });

  it("rejects requests without the valid machine token", async () => {
    const status = vi.fn().mockResolvedValue({ runningSeriesIds: [], unfinishedArenaCount: 0 });
    const deps = {
      getActiveTournamentId: vi.fn().mockResolvedValue(undefined),
      setActiveTournamentId: vi.fn(),
      isAutopilotEnabled: vi.fn().mockResolvedValue(true),
      setAutopilotEnabled: vi.fn(),
      getAutoplayerPolicy: vi.fn().mockResolvedValue({ mode: "solo_fallback" }),
      setAutoplayerPolicy: vi.fn(),
      readRuntimeState: status,
      hasRunner: vi.fn().mockReturnValue(false),
      runWhileIdle: async (task) => ({ kind: "completed", value: await task() }),
      listCatalog: vi.fn(),
      getRunningSeriesId: vi.fn(),
      findSeries: vi.fn(),
      setSeriesPriority: vi.fn(),
      setSeriesStream: vi.fn(),
      requestSeriesSkip: vi.fn(),
      hasPaidEntry: vi.fn(),
      acquirePublishLock: vi.fn(),
      appendAudit: vi.fn(),
      listAudits: vi.fn(),
      discover: vi.fn(),
      inspect: vi.fn(),
      activate: vi.fn(),
      leaderboard: fakeLeaderboard(),
      queueLeaderboardRecompute: vi.fn(),
    } satisfies OperatorControlDependencies;
    server = createOperatorControlServer({
      machineToken: "test-machine-token-with-at-least-32-characters",
      service: new OperatorControlService(deps, "test-revision"),
    });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;

    const missing = await fetch(`${baseUrl}/status`);
    const wrong = await fetch(`${baseUrl}/status`, { headers: { authorization: "Bearer wrong" } });
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(status).not.toHaveBeenCalled();

    const valid = await fetch(`${baseUrl}/status`, {
      headers: { authorization: "Bearer test-machine-token-with-at-least-32-characters" },
    });
    expect(valid.status).toBe(200);
    expect(status).toHaveBeenCalledOnce();
  });
});

describe("operator control leaderboard routes", () => {
  let server: ReturnType<typeof createOperatorControlServer> | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
    server = undefined;
  });

  async function start(service: Partial<OperatorControlService>): Promise<string> {
    server = createOperatorControlServer({ machineToken: TOKEN, service: service as OperatorControlService });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    return `http://localhost:${(server.address() as AddressInfo).port}`;
  }

  const headers = {
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json",
    "x-operator-id": "123",
    "x-operator-login": "operator",
  };

  it("serves the admin leaderboard", async () => {
    const body = {
      scopes: [],
      competitions: [{ id: "c1", name: "Cup", scopeIds: [], arenasWithResults: 0, unfinished: true }],
    };
    const baseUrl = await start({ leaderboard: vi.fn().mockResolvedValue(body) });
    const response = await fetch(`${baseUrl}/leaderboard`, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
  });

  it("trims the competition search and treats a blank one as none", async () => {
    const leaderboard = vi.fn().mockResolvedValue({ scopes: [], competitions: [] });
    const baseUrl = await start({ leaderboard });

    expect((await fetch(`${baseUrl}/leaderboard?q=%20Group%20`, { headers })).status).toBe(200);
    expect((await fetch(`${baseUrl}/leaderboard?q=%20%20`, { headers })).status).toBe(200);
    expect((await fetch(`${baseUrl}/leaderboard`, { headers })).status).toBe(200);
    expect(leaderboard.mock.calls).toEqual([["Group"], [undefined], [undefined]]);
  });

  it("rejects a competition search that is too long or repeated", async () => {
    const leaderboard = vi.fn();
    const baseUrl = await start({ leaderboard });

    expect((await fetch(`${baseUrl}/leaderboard?q=${"a".repeat(81)}`, { headers })).status).toBe(400);
    expect((await fetch(`${baseUrl}/leaderboard?q=a&q=b`, { headers })).status).toBe(400);
    expect(leaderboard).not.toHaveBeenCalled();
  });

  it("validates leaderboard mutations before running them", async () => {
    const mutate = vi.fn().mockResolvedValue({ result: { status: "succeeded" } });
    const baseUrl = await start({ mutate });
    const post = (command: unknown) => fetch(`${baseUrl}/mutations`, { method: "POST", headers, body: JSON.stringify(command) });

    expect((await post({ type: "leaderboard.scope.create", name: "   " })).status).toBe(400);
    expect((await post({ type: "leaderboard.scope.current.set", scopeId: "not-a-uuid" })).status).toBe(400);
    expect((await post({ type: "leaderboard.competition.add", scopeId: "3f0c5b9e-8f3a-4d7e-9a51-2b6f0c1d4e7a" })).status).toBe(400);
    expect(mutate).not.toHaveBeenCalled();

    expect((await post({ type: "leaderboard.scope.create", name: "  Autumn  " })).status).toBe(200);
    expect(mutate).toHaveBeenCalledWith({ type: "leaderboard.scope.create", name: "Autumn" }, { id: "123", login: "operator" }, expect.any(String));

    expect((await post({ type: "leaderboard.recompute" })).status).toBe(200);
    expect(mutate).toHaveBeenLastCalledWith({ type: "leaderboard.recompute" }, { id: "123", login: "operator" }, expect.any(String));
  });

  it("validates mark mutations before running them", async () => {
    const mutate = vi.fn().mockResolvedValue({ result: { status: "succeeded" } });
    const baseUrl = await start({ mutate });
    const post = (command: unknown) => fetch(`${baseUrl}/mutations`, { method: "POST", headers, body: JSON.stringify(command) });
    const scopeId = "3f0c5b9e-8f3a-4d7e-9a51-2b6f0c1d4e7a";
    const userId = "9b1d2c3e-4f5a-4b6c-8d7e-0f1a2b3c4d5e";

    expect((await post({ type: "leaderboard.mark.draft.set", scopeId, userId, action: "ban" })).status).toBe(400);
    expect((await post({ type: "leaderboard.mark.draft.set", scopeId, userId: "not-a-uuid", action: "approve" })).status).toBe(400);
    expect((await post({ type: "leaderboard.mark.draft.set", scopeId, userId, action: "disqualify", reason: "   " })).status).toBe(400);
    expect((await post({ type: "leaderboard.mark.draft.set", scopeId, userId, action: "disqualify", reason: "a".repeat(281) })).status).toBe(400);
    expect((await post({ type: "leaderboard.mark.draft.remove", scopeId })).status).toBe(400);
    expect((await post({ type: "leaderboard.marks.apply" })).status).toBe(400);
    expect(mutate).not.toHaveBeenCalled();

    expect((await post({ type: "leaderboard.mark.draft.set", scopeId, userId, action: "disqualify", reason: "  Second account  " })).status).toBe(200);
    expect(mutate).toHaveBeenLastCalledWith(
      { type: "leaderboard.mark.draft.set", scopeId, userId, action: "disqualify", reason: "Second account" },
      { id: "123", login: "operator" },
      expect.any(String),
    );
    expect((await post({ type: "leaderboard.mark.draft.remove", scopeId, userId })).status).toBe(200);
    expect((await post({ type: "leaderboard.marks.apply", scopeId })).status).toBe(200);
  });

  it("validates the scope end mutation before running it, and no longer takes a separate finalize", async () => {
    const mutate = vi.fn().mockResolvedValue({ result: { status: "succeeded" } });
    const baseUrl = await start({ mutate });
    const post = (command: unknown) => fetch(`${baseUrl}/mutations`, { method: "POST", headers, body: JSON.stringify(command) });
    const scopeId = "3f0c5b9e-8f3a-4d7e-9a51-2b6f0c1d4e7a";

    expect((await post({ type: "leaderboard.scope.close" })).status).toBe(400);
    expect((await post({ type: "leaderboard.scope.close", scopeId: "not-a-uuid" })).status).toBe(400);
    expect((await post({ type: "leaderboard.scope.finalize", scopeId })).status).toBe(400);
    expect(mutate).not.toHaveBeenCalled();
    expect((await post({ type: "leaderboard.scope.close", scopeId })).status).toBe(200);
  });

  it("validates prize mutations before running them", async () => {
    const mutate = vi.fn().mockResolvedValue({ result: { status: "succeeded" } });
    const baseUrl = await start({ mutate });
    const post = (command: unknown) => fetch(`${baseUrl}/mutations`, { method: "POST", headers, body: JSON.stringify(command) });
    const scopeId = "3f0c5b9e-8f3a-4d7e-9a51-2b6f0c1d4e7a";
    const imageUrl = "https://cdn.example.com/skins/awp.png";

    for (const place of [0, 101, 1.5]) {
      expect((await post({ type: "leaderboard.prize.set", scopeId, place, imageUrl })).status).toBe(400);
    }
    for (const badUrl of ["http://cdn.example.com/awp.png", "javascript:alert(1)", "not a url", `https://cdn.example.com/${"a".repeat(2048)}`]) {
      expect((await post({ type: "leaderboard.prize.set", scopeId, place: 1, imageUrl: badUrl })).status).toBe(400);
    }
    expect((await post({ type: "leaderboard.prize.remove", scopeId, place: 0 })).status).toBe(400);
    expect((await post({ type: "leaderboard.prize.sent", scopeId: "not-a-uuid", place: 1 })).status).toBe(400);
    expect((await post({ type: "leaderboard.prize.sent", scopeId, place: 101 })).status).toBe(400);
    expect(mutate).not.toHaveBeenCalled();

    expect((await post({ type: "leaderboard.prize.set", scopeId, place: 100, imageUrl: `  ${imageUrl}  ` })).status).toBe(200);
    expect(mutate).toHaveBeenLastCalledWith(
      { type: "leaderboard.prize.set", scopeId, place: 100, imageUrl },
      { id: "123", login: "operator" },
      expect.any(String),
    );
    expect((await post({ type: "leaderboard.prize.set", scopeId, place: 1, imageUrl: "HTTPS://CDN.example.com/skins/awp.png" })).status).toBe(200);
    expect(mutate).toHaveBeenLastCalledWith(
      { type: "leaderboard.prize.set", scopeId, place: 1, imageUrl: "https://cdn.example.com/skins/awp.png" },
      { id: "123", login: "operator" },
      expect.any(String),
    );
    expect((await post({ type: "leaderboard.prize.remove", scopeId, place: 1 })).status).toBe(200);
    expect((await post({ type: "leaderboard.prize.sent", scopeId, place: 1 })).status).toBe(200);
  });
});
