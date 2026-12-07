import { useEffect, useState } from "react";
import type { AdminAutoplayersResponse, AutoplayerStats } from "@arena/contracts";
import { AdminApiError, readAutoplayers } from "./api.js";

const amount = new Intl.NumberFormat("en-US");
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

function StatsRow({ wallet, stats }: { wallet?: string; stats: AutoplayerStats }) {
  return (
    <tr>
      <th scope="row">{wallet === undefined ? "Total" : <code title={wallet}>{wallet}</code>}</th>
      <td>{stats?.confirmedEntries ?? 0}</td>
      <td>{stats?.completed ?? 0}</td>
      <td>{stats?.wins ?? 0} / {stats?.ties ?? 0} / {stats?.losses ?? 0}</td>
      <td>{stats?.winRate == null ? "—" : percent.format(stats.winRate)}</td>
      <td>{amount.format(BigInt(stats?.funds.netAfterRent ?? "0"))}</td>
      <td>{stats?.payoutPending ?? 0}</td>
      <td>{stats?.payoutBlocked ?? 0}</td>
    </tr>
  );
}

export function AutoplayersPage({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [data, setData] = useState<AdminAutoplayersResponse>();
  const [request, setRequest] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    void readAutoplayers(controller.signal).then((value) => {
      if (!controller.signal.aborted) {
        setData(value);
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

  return (
    <section className="page" aria-busy={loading}>
      <header className="page__header">
        <h1>Autoplayers</h1>
        <button className="secondary-action" type="button" disabled={loading} onClick={() => setRequest((value) => value + 1)}>
          {loading ? "Loading…" : "Refresh"}
        </button>
      </header>
      {failed && <p className="status-alert" role="alert">Could not load Autoplayer analytics. Refresh to retry.</p>}
      {data !== undefined && (
        <section className="catalog-table-section" aria-label="Performance">
          <div className="catalog-table-wrap" role="region" aria-label="Autoplayer performance table" tabIndex={0}>
            <table className="catalog-table autoplayer-table">
              <thead><tr>
                <th scope="col">Wallet</th><th scope="col">Entries</th><th scope="col">Games</th>
                <th scope="col">Wins / Ties / Losses</th><th scope="col">Win rate</th>
                <th scope="col" title="Confirmed payouts and refunds minus entries, known fees and entry-pass rent">Net (lamports)</th>
                <th scope="col">Payouts pending</th><th scope="col">Payouts blocked</th>
              </tr></thead>
              <tbody>
                <StatsRow stats={data.totals} />
                {data.players.map(({ walletAddress, stats }) => <StatsRow key={walletAddress} wallet={walletAddress} stats={stats} />)}
                {data.players.length === 0 && <tr><td colSpan={8}>No Autoplayer entries yet.</td></tr>}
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
    </section>
  );
}
