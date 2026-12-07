import { expect, it } from "vitest";
import { parseAutoplayerPolicy } from "../autoplayer-policy.js";

it("defaults unconfigured arenas to solo fallback without changing saved counts", () => {
  expect(parseAutoplayerPolicy(undefined)).toEqual({ mode: "solo_fallback" });
  expect(parseAutoplayerPolicy("0")).toEqual({ mode: "off" });
  expect(parseAutoplayerPolicy("2")).toEqual({ mode: "all_nonempty", count: 2 });
  expect(parseAutoplayerPolicy('{"mode":"all_nonempty","count":21}')).toEqual({ mode: "off" });
});
