import type {
  AdminAutoplayersResponse,
  AdminAutoplayerWithdrawal,
  AdminCatalogResponse,
  AdminControlStatus,
  AdminLeaderboardResponse,
  AdminMutationCommand,
  AdminMutationResult,
  AdminOverviewStats,
  Cs2OperatorDiscoveryPayload,
  OperatorAuditPage,
} from "@arena/contracts";
import type { AdminSessionResponse } from "../shared/session.js";

export interface MutationResponse {
  httpStatus: number;
  result: AdminMutationResult;
}

export class AdminApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function readSession(): Promise<AdminSessionResponse | undefined> {
  const response = await fetch("/api/session", { headers: { accept: "application/json" } });
  if (response.status === 401) return undefined;
  if (!response.ok) throw new Error("Session service is unavailable");
  return response.json() as Promise<AdminSessionResponse>;
}

export async function logout(session: AdminSessionResponse): Promise<void> {
  const response = await fetch("/auth/logout", {
    method: "POST",
    headers: { "x-csrf-token": session.csrfToken },
  });
  if (!response.ok) throw new Error("Could not sign out");
}

export async function readControlStatus(): Promise<AdminControlStatus> {
  const response = await fetch("/api/control/status", { headers: { accept: "application/json" } });
  if (!response.ok) throw new AdminApiError("Runtime status is unavailable", response.status);
  return response.json() as Promise<AdminControlStatus>;
}

export async function readControlCatalog(): Promise<AdminCatalogResponse> {
  const response = await fetch("/api/control/catalog", { headers: { accept: "application/json" } });
  if (!response.ok) throw new AdminApiError("Series catalog is unavailable", response.status);
  return response.json() as Promise<AdminCatalogResponse>;
}

export async function readOverviewStats(signal: AbortSignal): Promise<AdminOverviewStats> {
  const response = await fetch("/api/control/overview-stats", { headers: { accept: "application/json" }, signal });
  if (!response.ok) throw new AdminApiError("CS2 statistics are unavailable", response.status);
  return response.json() as Promise<AdminOverviewStats>;
}

export async function readLeaderboard(query?: string): Promise<AdminLeaderboardResponse> {
  const suffix = query === undefined ? "" : `?${new URLSearchParams({ q: query }).toString()}`;
  const response = await fetch(`/api/control/leaderboard${suffix}`, { headers: { accept: "application/json" } });
  if (!response.ok) throw new AdminApiError("Leaderboard is unavailable", response.status);
  return response.json() as Promise<AdminLeaderboardResponse>;
}

export async function readAutoplayers(signal: AbortSignal): Promise<AdminAutoplayersResponse> {
  const response = await fetch("/api/control/autoplayers", { headers: { accept: "application/json" }, signal });
  if (!response.ok) throw new AdminApiError("Autoplayer analytics are unavailable", response.status);
  return response.json() as Promise<AdminAutoplayersResponse>;
}

export async function readAutoplayerWithdrawal(wallet: string, fresh: boolean): Promise<AdminAutoplayerWithdrawal> {
  const response = await fetch(`/api/control/autoplayers/${encodeURIComponent(wallet)}/withdrawal${fresh ? "?fresh=true" : ""}`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new AdminApiError("Could not load withdrawal", response.status);
  return response.json() as Promise<AdminAutoplayerWithdrawal>;
}

export async function inspectGridSeries(gridSeriesId: string): Promise<Cs2OperatorDiscoveryPayload> {
  const response = await fetch(`/api/control/series/${encodeURIComponent(gridSeriesId)}`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new AdminApiError("GRID Series lookup failed", response.status);
  return response.json() as Promise<Cs2OperatorDiscoveryPayload>;
}

export async function discoverGridSeries(): Promise<Cs2OperatorDiscoveryPayload> {
  const response = await fetch("/api/control/discovery", { headers: { accept: "application/json" } });
  if (!response.ok) throw new AdminApiError("GRID discovery failed", response.status);
  return response.json() as Promise<Cs2OperatorDiscoveryPayload>;
}

export async function readAudit(filters: {
  actorId?: string;
  from?: string;
  to?: string;
  cursor?: string;
}): Promise<OperatorAuditPage> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) query.set(key, value);
  }
  const suffix = query.size === 0 ? "" : `?${query.toString()}`;
  const response = await fetch(`/api/control/audit${suffix}`, { headers: { accept: "application/json" } });
  if (!response.ok) throw new AdminApiError("Operator audit is unavailable", response.status);
  return response.json() as Promise<OperatorAuditPage>;
}

export async function mutateControl(
  session: AdminSessionResponse,
  command: AdminMutationCommand,
): Promise<MutationResponse> {
  const response = await fetch("/api/control/mutations", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-csrf-token": session.csrfToken,
    },
    body: JSON.stringify(command),
  });
  if (!response.ok && response.status !== 409) throw new AdminApiError("Control command failed", response.status);
  return {
    httpStatus: response.status,
    result: await response.json() as AdminMutationResult,
  };
}

export async function setAutopilot(session: AdminSessionResponse, enabled: boolean): Promise<MutationResponse> {
  return mutateControl(session, { type: "autopilot.set", enabled });
}
