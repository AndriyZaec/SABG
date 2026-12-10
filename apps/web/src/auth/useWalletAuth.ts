import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import bs58 from "bs58";
import type { User } from "@arena/contracts";
import { getAuthToken, requestNonce, updateNickname, walletSignIn, setAuthToken } from "../api/client.js";

type Status = "idle" | "signing" | "error";

export interface WalletAuth {
  connected: boolean;
  address: string | null;
  user: User | null;
  token: string | null;
  status: Status;
  error?: string;
  signIn: () => Promise<boolean>;
  signOut: () => void;
  saveNickname: (username: string) => Promise<void>;
  /** Adopt a session issued elsewhere (the join flow returns a token on seat — one signature). */
  setSession: (token: string, user: User) => void;
}

// Persist the session so a reload / navigation doesn't force another wallet signature.
const SESSION_KEY = "arena.session";
interface StoredSession {
  token: string;
  user: User;
  address: string;
}
function loadSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as StoredSession) : null;
  } catch {
    return null;
  }
}
function saveSession(s: StoredSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable — session just won't survive reloads */
  }
}
function clearSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
}

/** Connect-then-sign-in: fetch server challenge → wallet signs → verify server-side. */
export function useWalletAuth(): WalletAuth {
  const { publicKey, signMessage, connected } = useWallet();
  const [user, setUser] = useState<User | null>(() => loadSession()?.user ?? null);
  const [token, setToken] = useState<string | null>(() => {
    const s = loadSession();
    if (s?.token) setAuthToken(s.token); // restore the API token before any authed call fires
    return s?.token ?? null;
  });
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | undefined>();
  // Wallet the current session belongs to — used to drop a restored session if the wallet changes.
  const sessionAddress = useRef<string | null>(loadSession()?.address ?? null);

  const signIn = useCallback(async () => {
    if (!publicKey || !signMessage) return false;
    const address = publicKey.toBase58();
    setStatus("signing");
    setError(undefined);
    try {
      const { message } = await requestNonce({ walletAddress: address });
      const signature = bs58.encode(
        await signMessage(new TextEncoder().encode(message)),
      );
      const res = await walletSignIn({ walletAddress: address, message, signature });
      setAuthToken(res.token);
      setUser(res.user);
      setToken(res.token);
      sessionAddress.current = address;
      saveSession({ token: res.token, user: res.user, address });
      setStatus("idle");
      return true;
    } catch (e) {
      setStatus("error");
      setError(e instanceof Error ? e.message : "Sign-in failed");
      return false;
    }
  }, [publicKey, signMessage]);

  const signOut = useCallback(() => {
    setAuthToken(null);
    setUser(null);
    setToken(null);
    setStatus("idle");
    setError(undefined);
    sessionAddress.current = null;
    clearSession();
  }, []);

  // Adopt a session minted by the join flow (backend issues a token on seat), so there's just one
  // wallet signature to play — no separate sign-in message.
  const setSession = useCallback((newToken: string, newUser: User) => {
    setAuthToken(newToken);
    setUser(newUser);
    setToken(newToken);
    setStatus("idle");
    setError(undefined);
    sessionAddress.current = newUser.walletAddress;
    saveSession({ token: newToken, user: newUser, address: newUser.walletAddress });
  }, []);

  const saveNickname = useCallback(async (username: string) => {
    if (!user || !token || getAuthToken() !== token || !connected || publicKey?.toBase58() !== user.walletAddress) {
      throw new Error("Sign in with your wallet and try again.");
    }
    const updated = await updateNickname(username, user);
    if (getAuthToken() !== token) return;
    setUser(updated);
    saveSession({ token, user: updated, address: updated.walletAddress });
  }, [connected, publicKey, token, user]);

  // No auto sign-in: identity comes from the join. Only drop a restored session that belongs to a
  // different wallet than the one now connected.
  useEffect(() => {
    if (!connected || !publicKey) return;
    const address = publicKey.toBase58();
    if (user && sessionAddress.current && sessionAddress.current !== address) {
      signOut();
    }
  }, [connected, publicKey, user, signOut]);

  return {
    connected,
    address: publicKey?.toBase58() ?? null,
    user,
    token,
    status,
    error,
    signIn,
    signOut,
    saveNickname,
    setSession,
  };
}
