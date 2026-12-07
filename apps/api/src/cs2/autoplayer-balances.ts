import { Connection, PublicKey } from "@solana/web3.js";
import { onchainConfig } from "../onchain/config.js";

export async function readAutoplayerBalances(wallets: readonly string[]): Promise<ReadonlyMap<string, number>> {
  const balances = new Map<string, number>();
  if (wallets.length === 0 || !onchainConfig.enabled) return balances;
  const signal = AbortSignal.timeout(3_000);
  try {
    const connection = new Connection(onchainConfig.rpcUrl, {
      commitment: "confirmed",
      disableRetryOnRateLimit: true,
      fetchMiddleware: (url, options, fetch) => fetch(url, { ...options, signal }),
    });
    for (let offset = 0; offset < wallets.length; offset += 100) {
      signal.throwIfAborted();
      const batch = wallets.slice(offset, offset + 100);
      const accounts = await connection.getMultipleAccountsInfo(batch.map((wallet) => new PublicKey(wallet)));
      batch.forEach((wallet, index) => {
        const account = accounts[index];
        if (account === null) balances.set(wallet, 0);
        else if (account !== undefined && Number.isSafeInteger(account.lamports)) balances.set(wallet, account.lamports);
      });
    }
  } catch {
    // A balance lookup must not make the operator controls unavailable.
  }
  return balances;
}
