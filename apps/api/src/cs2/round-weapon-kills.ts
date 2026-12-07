import { CS2_WEAPON_WHITELIST, type Cs2GameSnapshot, type Cs2Weapon } from "@arena/contracts";

/** Only learns from snapshots that prove one completed round with continuous counters. */
export function completedRoundWeaponKills(before: Cs2GameSnapshot, after: Cs2GameSnapshot): Cs2Weapon[] | undefined {
  const [first, second] = before.teams;
  const nextFirst = after.teams.find(({ teamId }) => teamId === first.teamId);
  const nextSecond = after.teams.find(({ teamId }) => teamId === second.teamId);
  if (first.teamId === second.teamId || nextFirst === undefined || nextSecond === undefined) return undefined;

  const a = nextFirst.score - first.score;
  const b = nextSecond.score - second.score;
  if (!((a === 1 && b === 0) || (a === 0 && b === 1))) return undefined;

  const weapons: Cs2Weapon[] = [];
  for (const weapon of CS2_WEAPON_WHITELIST) {
    const count = (team: typeof first) => team.weaponKills.find(({ weaponName }) => weaponName === weapon)?.count ?? 0;
    const firstDelta = count(nextFirst) - count(first);
    const secondDelta = count(nextSecond) - count(second);
    if (!Number.isSafeInteger(firstDelta) || firstDelta < 0 || !Number.isSafeInteger(secondDelta) || secondDelta < 0) return undefined;
    if (firstDelta + secondDelta > 0) weapons.push(weapon);
  }
  return weapons;
}
