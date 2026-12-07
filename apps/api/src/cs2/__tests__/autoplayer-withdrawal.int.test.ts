import { randomBytes } from "node:crypto";
import { Connection, Keypair, SystemInstruction, Transaction } from "@solana/web3.js";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createAutoplayerWallet } from "../autoplayer-vault.js";

vi.mock("@solana/web3.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/web3.js")>();
  return { ...actual, Connection: class extends actual.Connection {
    constructor(...args: ConstructorParameters<typeof actual.Connection>) {
      super(...args);
      this.getBlockHeight = async () => 90;
    }
  } };
});

vi.mock("../../onchain/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../onchain/config.js")>();
  return { onchainConfig: { ...actual.onchainConfig, enabled: true } };
});

describe.skipIf(!process.env.DATABASE_URL)("Autoplayer withdrawals", () => {
  it("rejects an enabled wallet and a changed quote, then retries only the persisted transfer", async () => {
    const { db } = await import("../../db/client.js");
    const { cs2Autoplayers, cs2AutoplayerWithdrawals } = await import("../../db/schema.js");
    const { autoplayerRepository } = await import("../../db/repositories/autoplayer.repository.js");
    const { autoplayersWithdrawalQuote, withdrawAutoplayer } = await import("../autoplayer-withdrawal.js");
    const key = randomBytes(32);
    const wallet = createAutoplayerWallet(key);
    vi.stubEnv("CS2_AUTOPLAYER_WRAP_KEY", key.toString("base64"));
    key.fill(0);
    vi.spyOn(Connection.prototype, "getGenesisHash").mockResolvedValue("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
    vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 });
    vi.spyOn(Connection.prototype, "getFeeForMessage").mockResolvedValue({ context: { slot: 1 }, value: 5_000 });
    const balance = vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(10_000_000);
    const status = vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({ context: { slot: 1 }, value: [null] });
    const send = vi.spyOn(Connection.prototype, "sendRawTransaction").mockRejectedValueOnce(new Error("RPC timeout"));
    send.mockResolvedValue("submitted");
    try {
      await autoplayerRepository.create(wallet);
      await autoplayerRepository.setEnabled(wallet.walletAddress, true);
      expect(await autoplayersWithdrawalQuote(wallet.walletAddress, false)).toMatchObject({ status: "blocked" });
      await autoplayerRepository.setEnabled(wallet.walletAddress, false);
      const quote = await autoplayersWithdrawalQuote(wallet.walletAddress, false);
      if (quote.status !== "ready") throw new Error(`Expected a quote, got ${quote.status}`);
      const command = { ...quote, type: "autoplayers.withdraw", walletAddress: wallet.walletAddress } as const;
      balance.mockResolvedValueOnce(1_000_000);
      expect(await withdrawAutoplayer(command)).toMatchObject({ status: "blocked" });
      expect(send).not.toHaveBeenCalled();

      const pending = await withdrawAutoplayer(command);
      expect(pending).toMatchObject({ status: "pending", lamports: 9_995_000 });
      expect(await autoplayerRepository.setEnabled(wallet.walletAddress, true)).toBe(false);
      const retry = { type: "autoplayers.withdraw.retry", walletAddress: wallet.walletAddress, quoteId: quote.quoteId } as const;
      expect(await withdrawAutoplayer(retry)).toEqual(pending);
      expect(send).toHaveBeenCalledTimes(2);
      const firstBytes = send.mock.calls[0]![0];
      expect(send.mock.calls[1]![0]).toEqual(firstBytes);
      const instruction = SystemInstruction.decodeTransfer(Transaction.from(firstBytes).instructions[0]!);
      expect(instruction.toPubkey.toBase58()).toBe(quote.treasuryAddress);
      expect(instruction.lamports).toBe(9_995_000n);

      status.mockResolvedValue({ context: { slot: 2 }, value: [{ slot: 2, confirmations: null, err: null, confirmationStatus: "finalized" }] });
      expect(await withdrawAutoplayer(retry)).toMatchObject({ status: "finalized" });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await db.delete(cs2AutoplayerWithdrawals).where(eq(cs2AutoplayerWithdrawals.walletAddress, wallet.walletAddress));
      await db.delete(cs2Autoplayers).where(eq(cs2Autoplayers.walletAddress, wallet.walletAddress));
    }
  });
});
