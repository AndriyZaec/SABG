import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Keypair } from "@solana/web3.js";

export function readAutoplayerWrappingKey(): Buffer | undefined {
  const value = process.env.CS2_AUTOPLAYER_WRAP_KEY;
  if (value === undefined || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return undefined;
  const key = Buffer.from(value, "base64");
  if (key.toString("base64") === value) return key;
  key.fill(0);
  return undefined;
}

const associatedData = (wallet: string): Buffer => Buffer.from(`sabg:cs2:autoplayer:v1:${wallet}`);

export function createAutoplayerWallet(key: Buffer): { walletAddress: string; sealedSeed: string } {
  const seed = randomBytes(32);
  try {
    const walletAddress = Keypair.fromSeed(seed).publicKey.toBase58();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(associatedData(walletAddress));
    const ciphertext = Buffer.concat([cipher.update(seed), cipher.final()]);
    return { walletAddress, sealedSeed: `v1:${Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64")}` };
  } finally {
    seed.fill(0);
  }
}

export function openAutoplayerWallet(walletAddress: string, sealedSeed: string, key: Buffer): Keypair {
  if (!sealedSeed.startsWith("v1:")) throw new Error("Unsupported Autoplayer key format");
  const bytes = Buffer.from(sealedSeed.slice(3), "base64");
  if (bytes.length !== 60) throw new Error("Invalid Autoplayer key format");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(associatedData(walletAddress));
  cipher.setAuthTag(bytes.subarray(12, 28));
  const seed = cipher.update(bytes.subarray(28));
  try {
    cipher.final();
    const signer = Keypair.fromSeed(seed);
    if (signer.publicKey.toBase58() !== walletAddress) throw new Error("Autoplayer key does not match its wallet");
    return signer;
  } finally {
    seed.fill(0);
  }
}
