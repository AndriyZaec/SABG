import { useCallback, useEffect, useRef, useState } from "react";
import type { AdminAutoplayerWithdrawal } from "@arena/contracts";
import type { AdminSessionResponse } from "../shared/session.js";
import { AdminApiError, mutateControl, readAutoplayerWithdrawal } from "./api.js";

const number = new Intl.NumberFormat("en-US");

export function AutoplayerWithdrawalDialog({ wallet, session, onClose, onSessionExpired }: {
  wallet: string; session: AdminSessionResponse; onClose: () => void; onSessionExpired: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [quote, setQuote] = useState<AdminAutoplayerWithdrawal>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();

  const load = useCallback(async (fresh = false) => {
    setBusy(true);
    setError(undefined);
    try {
      setQuote(await readAutoplayerWithdrawal(wallet, fresh));
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 401) onSessionExpired();
      else setError("Could not read withdrawal status.");
    } finally {
      setBusy(false);
    }
  }, [wallet, onSessionExpired]);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    void load();
    return () => element?.close();
  }, [load]);

  async function submit() {
    if (quote?.status !== "ready" && quote?.status !== "pending") return;
    setBusy(true);
    setError(undefined);
    const { quoteId } = quote;
    try {
      const { result } = await mutateControl(session, quote.status === "ready"
        ? { type: "autoplayers.withdraw", walletAddress: wallet, quoteId, treasuryAddress: quote.treasuryAddress,
          lamports: quote.lamports, feeLamports: quote.feeLamports }
        : { type: "autoplayers.withdraw.retry", walletAddress: wallet, quoteId });
      setQuote(await readAutoplayerWithdrawal(wallet, false));
      if (result.status === "refused") setError(result.reason);
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 401) onSessionExpired();
      else setError("Could not verify the request. Refresh status before continuing.");
    } finally {
      setBusy(false);
    }
  }

  return <dialog className="confirm-modal autoplayer-withdrawal" ref={dialog} aria-labelledby="autoplayer-withdrawal-title" onCancel={(event) => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <h2 id="autoplayer-withdrawal-title">Withdraw to treasury</h2>
    <dl>
      <dt>Wallet</dt><dd><code>{wallet}</code></dd>
      {quote && quote.status !== "blocked" && <>
        <dt>Treasury</dt><dd><code>{quote.treasuryAddress}</code></dd>
        <dt>Amount</dt><dd>{number.format(quote.lamports)} lamports</dd>
        <dt>Fee</dt><dd>{number.format(quote.feeLamports)} lamports</dd>
        {"signature" in quote && <><dt>Status</dt><dd>{quote.status}</dd><dt>Signature</dt><dd><code>{quote.signature}</code></dd></>}
      </>}
    </dl>
    {quote?.status === "blocked" && <p>{quote.reason}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="confirm-modal__actions">
      <button className="secondary-action" type="button" disabled={busy} onClick={onClose}>Close</button>
      <button className="secondary-action" type="button" disabled={busy} onClick={() => void load(quote?.status !== "pending" && error === undefined)}>
        {busy ? "Checking…" : "Refresh"}
      </button>
      {(quote?.status === "ready" || quote?.status === "pending") &&
        <button className="danger-action" type="button" disabled={busy || error !== undefined} onClick={() => void submit()}>
          {quote.status === "ready" ? "Confirm withdrawal" : "Retry withdrawal"}
        </button>}
    </div>
  </dialog>;
}
