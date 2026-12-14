import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { NicknameTakenError } from "../api/client.js";
import { useAuth } from "./AuthContext.js";

/** Wallet connect + an account dropdown for the app session (sign-in / retry / out). */
export function SignInPanel() {
  const { connected, user, status, signIn, signOut, saveNickname } = useAuth();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const nickname = draft?.trim().normalize("NFC") ?? "";

  useEffect(() => {
    setOpen(false);
    setDraft(undefined);
    setSaveError(undefined);
  }, [connected, user?.id]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  return (
    <div className="nb-row nb-masthead__actions">
      <Link to="/guide" className="nb-masthead__guide" aria-label="Devnet guide" title="Devnet guide">
        <span className="nb-masthead__guide-label">Devnet guide</span>
        <svg className="nb-masthead__guide-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 5v16M12 5C9 3 5 3 2 4v16c3-1 7-1 10 1M12 5c3-2 7-2 10-1v16c-3-1-7-1-10 1" />
        </svg>
      </Link>
      <WalletMultiButton />

      {connected && (
        <div className="nb-menu" ref={ref}>
          <button
            ref={trigger}
            type="button"
            className={`nb-btn ${user ? "nb-btn--survive" : "nb-btn--plain"} nb-menu__trigger`}
            aria-label={user ? `Account: ${user.username}` : "Account"}
            title={user ? `Account: ${user.username}` : "Account"}
            aria-controls={open ? "account-options" : undefined}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <span className="nb-menu__label">{user ? user.username : "Account"}</span>
            <svg className="nb-menu__icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="8" r="4" />
              <path d="M4 21v-2a8 8 0 0 1 16 0v2" />
            </svg>
            <span className="nb-menu__caret">▾</span>
          </button>

          {open && (
            <div className="nb-menu__panel" id="account-options">
              {!user && (
                <button
                  type="button"
                  className="nb-menu__item"
                  onClick={() => {
                    setOpen(false);
                    void signIn();
                  }}
                >
                  {status === "error" ? "Retry sign-in" : "Sign in"}
                </button>
              )}
              {user && draft === undefined && (
                <button type="button" className="nb-menu__item" onClick={() => { setDraft(user.username); setSaveError(undefined); }}>
                  Edit nickname
                </button>
              )}
              {user && draft !== undefined && (
                <form className="nb-nickname" onSubmit={async (event) => {
                  event.preventDefault();
                  if (saving || nickname === user.username) return;
                  if (!/^[\p{L}\p{N}_-]{3,20}$/u.test(nickname)) {
                    setSaveError("Use 3–20 letters, numbers, underscores, or hyphens.");
                    return;
                  }
                  if (/^fan_/i.test(nickname)) {
                    setSaveError("Nicknames starting with fan_ are reserved.");
                    return;
                  }
                  setSaving(true);
                  setSaveError(undefined);
                  try {
                    await saveNickname(nickname);
                    setDraft(undefined);
                    setOpen(false);
                    trigger.current?.focus();
                  } catch (error) {
                    setSaveError(error instanceof NicknameTakenError ? error.message : "Couldn't save your nickname. Try again.");
                  } finally {
                    setSaving(false);
                  }
                }}>
                  <label htmlFor="account-nickname">Nickname</label>
                  <input id="account-nickname" autoFocus value={draft} disabled={saving} autoComplete="off"
                    aria-describedby="account-nickname-hint" aria-invalid={saveError ? true : undefined}
                    onChange={(event) => { setDraft(event.target.value); setSaveError(undefined); }} />
                  <small id="account-nickname-hint">Shown to other players. Use 3–20 letters, numbers, underscores, or hyphens.</small>
                  {saveError && <small role="alert">{saveError}</small>}
                  <div className="nb-nickname__actions">
                    <button type="button" className="nb-btn nb-btn--plain" disabled={saving} onClick={() => { setDraft(undefined); setSaveError(undefined); setOpen(false); trigger.current?.focus(); }}>Cancel</button>
                    <button type="submit" className="nb-btn nb-btn--survive" disabled={saving || nickname === user.username}>{saving ? "Saving…" : "Save"}</button>
                  </div>
                </form>
              )}
              {user && (
                <button
                  type="button"
                  className="nb-menu__item"
                  onClick={() => {
                    setOpen(false);
                    signOut();
                  }}
                >
                  Sign out
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
