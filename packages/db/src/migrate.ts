// Minimal hand-rolled migration runner (no migration framework — matches the project's
// "hand-rolled, no heavy frameworks" ethos). Applies migrations/*.sql in lexical order,
// each in its own transaction, tracked in a schema_migrations table. Idempotent.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

function quoteLiteral(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

async function applyRolePassword(client: Client, role: string, password: string | undefined): Promise<void> {
  if (!password) return;
  // `role` is a fixed constant from this file; ALTER ROLE ... PASSWORD is a utility
  // statement and cannot bind parameters, so the literal is escaped explicitly.
  await client.query(`ALTER ROLE ${role} PASSWORD ${quoteLiteral(password)}`);
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required (owner/superuser connection for DDL)");

  // Refuse the baked-in dev role passwords (0002 defaults: loop/harvester) in production.
  if (process.env.NODE_ENV === "production") {
    for (const v of ["SHL_LOOP_PASSWORD", "SHL_HARVESTER_PASSWORD"] as const) {
      if (!process.env[v]) {
        throw new Error(`${v} must be set in production (refusing to ship a dev-default role password)`);
      }
    }
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const applied = new Set(
      (await client.query<{ filename: string }>("SELECT filename FROM schema_migrations")).rows.map(
        (r) => r.filename,
      ),
    );

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`= skip   ${file}`);
        continue;
      }
      const sql = await readFile(join(MIGRATIONS_DIR, file), "utf8");
      console.log(`+ apply  ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed: ${(err as Error).message}`);
      }
    }

    // Honor env-provided role passwords (dev defaults are baked into 0002).
    await applyRolePassword(client, "shl_loop", process.env.SHL_LOOP_PASSWORD);
    await applyRolePassword(client, "shl_harvester", process.env.SHL_HARVESTER_PASSWORD);

    console.log("migrations up to date");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
