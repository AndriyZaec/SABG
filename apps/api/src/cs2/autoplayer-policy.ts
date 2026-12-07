import { MAX_AUTOPLAYERS_PER_ARENA, type AutoplayerPolicy } from "@arena/contracts";
import { z } from "zod";

export const autoplayerPolicySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off") }),
  z.object({ mode: z.literal("solo_fallback") }),
  z.object({ mode: z.literal("all_nonempty"), count: z.number().int().min(1).max(MAX_AUTOPLAYERS_PER_ARENA) }),
]);

export function parseAutoplayerPolicy(value: string | null | undefined): AutoplayerPolicy {
  if (value === undefined) return { mode: "solo_fallback" };
  if (value === null) return { mode: "off" };
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "number" && Number.isInteger(parsed) && parsed > 0 && parsed <= MAX_AUTOPLAYERS_PER_ARENA) {
      return { mode: "all_nonempty", count: parsed };
    }
    const policy = autoplayerPolicySchema.safeParse(parsed);
    return policy.success ? policy.data : { mode: "off" };
  } catch {
    return { mode: "off" };
  }
}

export function autoplayerCountForLobby(policy: AutoplayerPolicy, paidHumans: number): number {
  if (paidHumans === 0) return 0;
  switch (policy.mode) {
    case "off": return 0;
    case "solo_fallback": return paidHumans === 1 ? 1 : 0;
    case "all_nonempty": return policy.count;
  }
}
