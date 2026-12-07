import { closeDatabaseConnection } from "../db/client.js";
import { readAutoplayerStats } from "./opponent-stats.js";

try {
  const { totals } = await readAutoplayerStats();
  console.log(JSON.stringify(totals, null, 2));
} finally {
  await closeDatabaseConnection();
}
