import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { createAutoplayerWallet, openAutoplayerWallet } from "../autoplayer-vault.js";

it("recovers an Autoplayer signer only with the right key and public address", () => {
  const key = randomBytes(32);
  const wallet = createAutoplayerWallet(key);
  const other = createAutoplayerWallet(key);
  expect(openAutoplayerWallet(wallet.walletAddress, wallet.sealedSeed, key).publicKey.toBase58()).toBe(wallet.walletAddress);
  expect(() => openAutoplayerWallet(wallet.walletAddress, wallet.sealedSeed, randomBytes(32))).toThrow();
  expect(() => openAutoplayerWallet(other.walletAddress, wallet.sealedSeed, key)).toThrow();

  const payload = Buffer.from(wallet.sealedSeed.slice(3), "base64");
  payload[12] = payload[12]! ^ 1;
  expect(() => openAutoplayerWallet(wallet.walletAddress, `v1:${payload.toString("base64")}`, key)).toThrow();
});
