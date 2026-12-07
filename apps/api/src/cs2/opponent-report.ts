import { and, eq, sql } from "drizzle-orm";
import { closeDatabaseConnection, db } from "../db/client.js";
import { arenaResults, arenas, cs2OpponentEntries, entryPasses, payoutPlans, payouts } from "../db/schema.js";

try {
  const rows = await db.select({
    arenaStatus: arenas.status,
    entryAmount: entryPasses.amountLamports,
    entryStatus: entryPasses.status,
    fee: cs2OpponentEntries.txFeeLamports,
    rent: cs2OpponentEntries.entryRentLamports,
    won: arenaResults.won,
    winnerIds: payoutPlans.winnerIds,
    payoutState: payoutPlans.state,
    payoutAmount: sql<string>`coalesce((select sum(${payouts.amountLamports}) from ${payouts}
      where ${payouts.arenaId} = ${cs2OpponentEntries.arenaId} and ${payouts.userId} = ${cs2OpponentEntries.userId}
        and ${payouts.status} = 'sent'), 0)::text`,
  }).from(cs2OpponentEntries)
    .innerJoin(arenas, eq(arenas.id, cs2OpponentEntries.arenaId))
    .leftJoin(entryPasses, and(eq(entryPasses.arenaId, cs2OpponentEntries.arenaId), eq(entryPasses.userId, cs2OpponentEntries.userId)))
    .leftJoin(arenaResults, and(eq(arenaResults.arenaId, cs2OpponentEntries.arenaId), eq(arenaResults.userId, cs2OpponentEntries.userId)))
    .leftJoin(payoutPlans, eq(payoutPlans.arenaId, cs2OpponentEntries.arenaId));

  let wins = 0, ties = 0, losses = 0, unclassifiedFinished = 0;
  let entered = 0n, refunded = 0n, paid = 0n, transactionFees = 0n, entryRent = 0n;
  for (const row of rows) {
    const entry = BigInt(row.entryAmount ?? 0);
    entered += entry;
    if (row.entryStatus === "refunded") refunded += entry;
    paid += BigInt(row.payoutAmount);
    transactionFees += BigInt(row.fee ?? 0);
    entryRent += BigInt(row.rent ?? 0);
    if (row.arenaStatus !== "finished") continue;
    if (row.won === null || row.winnerIds === null) unclassifiedFinished++;
    else if (!row.won) losses++;
    else if (row.winnerIds.length > 1) ties++;
    else wins++;
  }
  const completed = wins + ties + losses;
  const netBeforeRent = paid + refunded - entered - transactionFees;
  console.log(JSON.stringify({
    recordedAttempts: rows.length,
    confirmedEntries: rows.filter((row) => row.entryStatus !== null).length,
    cancelled: rows.filter((row) => row.arenaStatus === "cancelled").length,
    completed, wins, ties, losses, unclassifiedFinished,
    winRate: completed === 0 ? null : wins / completed,
    payoutPending: rows.filter((row) => row.arenaStatus === "finished" && (row.payoutState === "queued" || row.payoutState === "paying")).length,
    payoutBlocked: rows.filter((row) => row.arenaStatus === "finished" && row.payoutState === "blocked").length,
    unknownEntryFees: rows.filter((row) => row.fee === null).length,
    funds: {
      unit: "lamports", entered: entered.toString(), refunded: refunded.toString(), paid: paid.toString(),
      transactionFees: transactionFees.toString(), entryRent: entryRent.toString(),
      netBeforeRent: netBeforeRent.toString(), netAfterRent: (netBeforeRent - entryRent).toString(),
    },
  }, null, 2));
} finally {
  await closeDatabaseConnection();
}
