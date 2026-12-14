import { useEffect, useState } from "react";
import { MAX_AUTOPLAYERS_PER_ARENA } from "@arena/contracts";
import type { AdminAutoplayersResponse, AdminMutationCommand, AutoplayerPolicy, AutoplayerStats } from "@arena/contracts";
import type { AdminSessionResponse } from "../shared/session.js";
import { AdminApiError, mutateControl, readAutoplayers } from "./api.js";
import { AutoplayerWithdrawalDialog } from "./AutoplayerWithdrawalDialog.js";

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const sol = new Intl.NumberFormat("en-US", { maximumFractionDigits: 9 });

function StatsRow({ wallet, name, stats, enabled, balanceLamports, toggle, withdraw, rename, busy }: {
  wallet?: string; stats?: AutoplayerStats; enabled?: boolean; toggle?: () => void; withdraw?: () => void; busy?: boolean;
  name?: string | null; rename?: () => void;
  balanceLamports?: number | null;
}) {
  const [copyStatus, setCopyStatus] = useState("");
  const shortWallet = wallet === undefined ? undefined : `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
  return (
    <tr>
      <th scope="row">{wallet === undefined ? "Total" : <div className="autoplayer-identity">
        <span>{name ?? "Unnamed Autoplayer"}</span>
        <button className="autoplayer-address" type="button" title={wallet} aria-label={`Copy wallet address ${wallet}`}
          onClick={async () => {
            try { await navigator.clipboard.writeText(wallet); setCopyStatus("Copied"); }
            catch { setCopyStatus(`Copy failed: ${wallet}`); }
          }}><code>{shortWallet}</code> · Copy</button>
        <span className="autoplayer-copy-status" role="status">{copyStatus}</span>
      </div>}</th>
      <td>{enabled === undefined ? (wallet === undefined ? "—" : "Unmanaged") : enabled ? "Enabled" : "Disabled"}</td>
      <td>{balanceLamports == null ? "—" : sol.format(balanceLamports / 1_000_000_000)}</td>
      <td>{stats?.confirmedEntries ?? 0}</td>
      <td>{stats?.completed ?? 0}</td>
      <td>{stats?.wins ?? 0} / {stats?.ties ?? 0} / {stats?.losses ?? 0}</td>
      <td>{stats?.winRate == null ? "—" : percent.format(stats.winRate)}</td>
      <td>{sol.format(Number(stats?.funds.netAfterRent ?? "0") / 1_000_000_000)}</td>
      <td>{stats?.payoutPending ?? 0}</td>
      <td>{stats?.payoutBlocked ?? 0}</td>
      <td>{rename && <button type="button" className="secondary-action" disabled={busy} onClick={rename}>Edit name</button>}
        {toggle && <button type="button" className="secondary-action" disabled={busy} onClick={toggle}
        aria-label={`${enabled ? "Disable" : "Enable"} ${wallet}`}>{enabled ? "Disable" : "Enable"}</button>}
        {withdraw && <button type="button" className="secondary-action" onClick={withdraw}>Withdraw</button>}</td>
    </tr>
  );
}

export function AutoplayersPage({ session, onSessionExpired }: { session: AdminSessionResponse; onSessionExpired: () => void }) {
  const [data, setData] = useState<AdminAutoplayersResponse>();
  const [request, setRequest] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<AutoplayerPolicy["mode"]>("solo_fallback");
  const [count, setCount] = useState("1");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [withdrawalWallet, setWithdrawalWallet] = useState<string>();
  const [nameEditor, setNameEditor] = useState<{ walletAddress: string; value: string }>();

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    void readAutoplayers(controller.signal).then((value) => {
      if (!controller.signal.aborted) {
        setData(value);
        setMode(value.policy.mode);
        setCount(value.policy.mode === "all_nonempty" ? String(value.policy.count) : "1");
      }
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      if (err instanceof AdminApiError && err.status === 401) onSessionExpired();
      else setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [request, onSessionExpired]);

  async function runCommand(command: AdminMutationCommand) {
    setSaving(true);
    setSaveError(undefined);
    try {
      const { result } = await mutateControl(session, command);
      if (result.status === "refused") setSaveError(result.reason);
      else {
        if (command.type === "autoplayers.name.set") setNameEditor(undefined);
        setRequest((current) => current + 1);
      }
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 401) onSessionExpired();
      else setSaveError("Could not update Autoplayers.");
    } finally {
      setSaving(false);
    }
  }

  const countValue = Number(count);
  const validCount = Number.isInteger(countValue) && countValue >= 1 && countValue <= MAX_AUTOPLAYERS_PER_ARENA;
  const policy: AutoplayerPolicy | undefined = mode !== "all_nonempty" ? { mode }
    : validCount ? { mode, count: countValue } : undefined;
  const changed = policy !== undefined && (policy.mode !== data?.policy.mode ||
    (policy.mode === "all_nonempty" && data.policy.mode === "all_nonempty" && policy.count !== data.policy.count));
  const help = mode === "off" ? "No Autoplayers are added to new games."
    : mode === "solo_fallback" ? "Adds one Autoplayer at lobby close if exactly one human has paid."
    : `Adds up to ${validCount ? countValue : "the limit"} at lobby close if at least one human has paid.`;

  const wallets = new Map<string, { name?: string | null; stats?: AutoplayerStats; enabled?: boolean; balanceLamports?: number | null }>();
  for (const { walletAddress, name, enabled, balanceLamports } of data?.registry ?? []) wallets.set(walletAddress, { name, enabled, balanceLamports });
  for (const { walletAddress, stats } of data?.players ?? []) wallets.set(walletAddress, { ...wallets.get(walletAddress), stats });

  return (
    <section className="page" aria-busy={loading}>
      <header className="page__header">
        <h1>Autoplayers</h1>
        <div className="autoplayer-settings">
          <button className="secondary-action" type="button" disabled={loading || saving} onClick={() => setRequest((value) => value + 1)}>
            {loading ? "Loading…" : "Refresh"}
          </button>
          <button className="primary-action" type="button" disabled={loading || saving || !data?.canCreate}
            title={data?.canCreate === false ? "Key storage is not configured" : undefined}
            onClick={() => void runCommand({ type: "autoplayers.create" })}>Create autoplayer</button>
        </div>
      </header>
      {failed && <p className="status-alert" role="alert">Could not load Autoplayer analytics. Refresh to retry.</p>}
      {data !== undefined && (
        <form onSubmit={(event) => {
          event.preventDefault();
          if (policy !== undefined && changed && !saving && !loading) void runCommand({ type: "autoplayers.policy.set", policy });
        }}>
          <div className="autoplayer-settings">
            <label className="field">Autoplayer mode
              <select value={mode} aria-describedby="autoplayer-mode-help" disabled={loading || saving}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === "off" || value === "solo_fallback" || value === "all_nonempty") setMode(value);
                }}>
                <option value="off">Off</option>
                <option value="solo_fallback">Solo fallback</option>
                <option value="all_nonempty">All non-empty arenas</option>
              </select>
            </label>
            {mode === "all_nonempty" && <label className="field">Max per arena
              <input type="number" required min={1} max={MAX_AUTOPLAYERS_PER_ARENA} step={1} value={count}
                disabled={loading || saving} onChange={(event) => setCount(event.target.value)} />
            </label>}
            <button className="secondary-action" type="submit" disabled={loading || saving || !changed}>
              {saving ? "Saving…" : "Save"}
            </button>
            <span className="autoplayer-pool-count">{data.registry.filter(({ enabled }) => enabled).length} enabled / {data.registry.length} total</span>
          </div>
          <p id="autoplayer-mode-help" className="autoplayer-mode-help">{help}</p>
        </form>
      )}
      {saveError !== undefined && <p className="status-alert" role="alert">{saveError}</p>}
      {nameEditor !== undefined && <form className="autoplayer-settings autoplayer-name-editor" onSubmit={(event) => {
        event.preventDefault();
        if (!saving && !loading) void runCommand({ type: "autoplayers.name.set", walletAddress: nameEditor.walletAddress, name: nameEditor.value.trim() || null });
      }}>
        <label className="field">Internal name · {nameEditor.walletAddress.slice(0, 6)}…{nameEditor.walletAddress.slice(-4)}
          <input autoFocus value={nameEditor.value} maxLength={40} disabled={saving}
            placeholder="Leave blank to remove the name" onChange={(event) => setNameEditor({ ...nameEditor, value: event.target.value })} />
        </label>
        <button className="primary-action" type="submit" disabled={saving || loading}>Save name</button>
        <button className="secondary-action" type="button" disabled={saving} onClick={() => setNameEditor(undefined)}>Cancel</button>
      </form>}
      {data !== undefined && (
        <section className="catalog-table-section" aria-label="Performance">
          <div className="catalog-table-wrap" role="region" aria-label="Autoplayer performance table" tabIndex={0}>
            <table className="catalog-table autoplayer-table">
              <thead><tr>
                <th scope="col">Autoplayer</th><th scope="col">Status</th><th scope="col">Balance (SOL)</th><th scope="col">Entries</th><th scope="col">Games</th>
                <th scope="col">Wins / Ties / Losses</th><th scope="col">Win rate</th>
                <th scope="col" title="Confirmed payouts and refunds minus entries, known fees and entry-pass rent">Match net (SOL)</th>
                <th scope="col">Payouts pending</th><th scope="col">Payouts blocked</th>
                <th scope="col">Actions</th>
              </tr></thead>
              <tbody>
                <StatsRow stats={data.totals} />
                {Array.from(wallets, ([walletAddress, row]) => <StatsRow key={walletAddress} wallet={walletAddress} {...row}
                  busy={loading || saving || (row.enabled === false && !data.canCreate)}
                  {...(row.enabled === undefined ? {} : {
                    rename: () => { setSaveError(undefined); setNameEditor({ walletAddress, value: row.name ?? "" }); },
                    toggle: () => void runCommand({ type: "autoplayers.enabled.set", walletAddress, enabled: !row.enabled }),
                    ...(row.enabled ? {} : { withdraw: () => setWithdrawalWallet(walletAddress) }),
                  })} />)}
                {wallets.size === 0 && <tr><td colSpan={11}>No Autoplayers yet.</td></tr>}
              </tbody>
            </table>
          </div>
          {(data.totals.unknownEntryFees > 0 || data.totals.unclassifiedFinished > 0) && (
            <p className="autoplayer-table-note">
              {data.totals.unknownEntryFees > 0 && `Entries without fee data: ${data.totals.unknownEntryFees}. `}
              {data.totals.unclassifiedFinished > 0 && `Games without a recorded result: ${data.totals.unclassifiedFinished}.`}
            </p>
          )}
        </section>
      )}
      {withdrawalWallet !== undefined && <AutoplayerWithdrawalDialog wallet={withdrawalWallet} session={session}
        onSessionExpired={onSessionExpired} onClose={() => setWithdrawalWallet(undefined)} />}
    </section>
  );
}
