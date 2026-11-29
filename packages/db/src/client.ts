// Pooled connections for the two least-privilege roles. Later packages (Collector,
// Reviewer, Harvester) import these rather than constructing their own pools, so the
// role separation (HANDOFF §2.8) is enforced by construction.
import { Pool } from "pg";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

let loopPool: Pool | undefined;
let harvesterPool: Pool | undefined;

/** Loop role: SELECT/INSERT on `heals` (append-only), read/write on working tables. */
export function loopClient(): Pool {
  loopPool ??= new Pool({ connectionString: requireEnv("SHL_LOOP_DATABASE_URL") });
  return loopPool;
}

/** Harvester role: privileged on `patterns` + `locator_strategies` for weekly promotions. */
export function harvesterClient(): Pool {
  harvesterPool ??= new Pool({ connectionString: requireEnv("SHL_HARVESTER_DATABASE_URL") });
  return harvesterPool;
}

export async function closeAll(): Promise<void> {
  await Promise.all([loopPool?.end(), harvesterPool?.end()]);
  loopPool = undefined;
  harvesterPool = undefined;
}
