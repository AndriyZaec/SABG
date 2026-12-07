import dotenv from "dotenv";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema.js";

dotenv.config();

const url = process.env["DATABASE_URL"];
if (!url) {
  throw new Error("DATABASE_URL is not set (see .env.example)");
}
export const databaseUrl: string = url;

const queryClient = postgres(databaseUrl);

const FIXTURE_RUNTIME_LOCK_NAMESPACE = 1_397_315_407;
const CS2_SERIES_RUNTIME_LOCK_NAMESPACE = 1_397_315_408;
const PAYOUT_LOCK_NAMESPACE = 1_397_315_410;
const ARENA_CANCELLATION_LOCK_NAMESPACE = 1_397_315_411;
export const OPERATOR_MUTATION_LOCK_ID = 1_397_315_409;

export type ReleaseDatabaseLock = () => Promise<void>;

export const db = drizzle(queryClient, { schema });
export type DatabaseTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function withPayoutLock(arenaId: string, run: () => Promise<void>): Promise<void> {
  const connection = await queryClient.reserve();
  try {
    const [row] = await connection<{ acquired: boolean }[]>`
      select pg_try_advisory_lock(${PAYOUT_LOCK_NAMESPACE}, hashtext(${arenaId})) as acquired
    `;
    if (!row?.acquired) throw new Error(`Payout job is already active for ${arenaId}`);
    try {
      await run();
    } finally {
      await connection`select pg_advisory_unlock(${PAYOUT_LOCK_NAMESPACE}, hashtext(${arenaId}))`;
    }
  } finally {
    connection.release();
  }
}

export async function checkDatabaseConnection(): Promise<void> {
  await queryClient`select 1`;
}

// Keep the reserved session locked so cleanup cannot race an active gateway across containers.
export async function tryAcquireFixtureRuntimeLock(
  fixtureId: number,
): Promise<ReleaseDatabaseLock | undefined> {
  const connection = await queryClient.reserve();
  try {
    const [row] = await connection<{ acquired: boolean }[]>`
      select pg_try_advisory_lock(${FIXTURE_RUNTIME_LOCK_NAMESPACE}, ${fixtureId}) as acquired
    `;
    if (!row?.acquired) {
      connection.release();
      return undefined;
    }
  } catch (error) {
    connection.release();
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await connection`
        select pg_advisory_unlock(${FIXTURE_RUNTIME_LOCK_NAMESPACE}, ${fixtureId})
      `;
    } finally {
      connection.release();
    }
  };
}

export async function tryAcquireSeriesRuntimeLock(
  gridSeriesId: string,
): Promise<ReleaseDatabaseLock | undefined> {
  return tryAcquireHashedLock(CS2_SERIES_RUNTIME_LOCK_NAMESPACE, gridSeriesId);
}

export function tryAcquireArenaCancellationLock(arenaId: string): Promise<ReleaseDatabaseLock | undefined> {
  return tryAcquireHashedLock(ARENA_CANCELLATION_LOCK_NAMESPACE, arenaId);
}

async function tryAcquireHashedLock(namespace: number, key: string): Promise<ReleaseDatabaseLock | undefined> {
  const connection = await queryClient.reserve();
  try {
    const [row] = await connection<{ acquired: boolean }[]>`
      select pg_try_advisory_lock(${namespace}, hashtext(${key})) as acquired
    `;
    if (!row?.acquired) {
      connection.release();
      return undefined;
    }
  } catch (error) {
    connection.release();
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await connection`
        select pg_advisory_unlock(${namespace}, hashtext(${key}))
      `;
    } finally {
      connection.release();
    }
  };
}

export async function tryAcquireOperatorMutationLock(): Promise<ReleaseDatabaseLock | undefined> {
  const connection = await queryClient.reserve();
  try {
    const [row] = await connection<{ acquired: boolean }[]>`
      select pg_try_advisory_lock(${OPERATOR_MUTATION_LOCK_ID}) as acquired
    `;
    if (!row?.acquired) {
      connection.release();
      return undefined;
    }
  } catch (error) {
    connection.release();
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await connection`select pg_advisory_unlock(${OPERATOR_MUTATION_LOCK_ID})`;
    } finally {
      connection.release();
    }
  };
}

export async function closeDatabaseConnection(): Promise<void> {
  await queryClient.end({ timeout: 5 });
}
