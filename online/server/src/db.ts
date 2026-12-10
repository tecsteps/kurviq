// Postgres: the connection, and the migrations (plain SQL files in
// ../migrations, applied in name order, each once, in one transaction with an
// advisory lock so two starts can't race).

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import postgres from "postgres";

export type Sql = postgres.Sql<{}>;

export const connect = (url: string, max = 10): Sql =>
  postgres(url, {
    max,
    idle_timeout: 60,
    connect_timeout: 10,
    // bigint (seq) as a JS number: scenes never get near 2^53 changes
    types: { bigint: { to: 20, from: [20], serialize: String, parse: Number } },
    transform: { undefined: null },
    onnotice: () => {},
  }) as unknown as Sql;

const MIGRATION_LOCK = 4_242_001;

/** apply the migrations in `dir` that weren't applied yet; the names applied now */
export const migrate = async (sql: Sql, dir: string): Promise<string[]> => {
  const files = readdirSync(dir)
    .filter((file) => /^\d{3}_[\w-]+\.sql$/.test(file))
    .sort((a, b) => a.localeCompare(b));
  const applied: string[] = [];
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${MIGRATION_LOCK})`;
    await tx`create table if not exists schema_migrations (name text primary key, at timestamptz not null default now())`;
    const done = new Set((await tx<{ name: string }[]>`select name from schema_migrations`).map((row) => row.name));
    for (const file of files) {
      if (!done.has(file)) {
        await tx.unsafe(readFileSync(path.join(dir, file), "utf8")); // NOSONAR S9382: migrations run in order, one after the other
        await tx`insert into schema_migrations (name) values (${file})`; // NOSONAR S9382: noted right after its migration, in the same order
        applied.push(file);
      }
    }
  });
  return applied;
};

/**
 * The role the app and the jobs connect as: reads and writes rows, can't
 * change the schema (migrations run as the owner, in the migrate container).
 * Made or updated after each migration run, with the password from .env.
 */
export const ensureAppRole = async (sql: Sql, password: string) => {
  const [exists] = await sql`select 1 from pg_roles where rolname = 'kurviq_app'`;
  // identifiers and the password can't be bound parameters in CREATE/ALTER ROLE: the password is quoted by Postgres' own quote_literal
  const [{ literal }] = await sql<{ literal: string }[]>`select quote_literal(${password}) as literal`;
  await sql.unsafe(`${exists ? "alter" : "create"} role kurviq_app with login password ${literal}`);
  await sql.unsafe(`
    grant connect on database ${(await sql<{ db: string }[]>`select current_database() as db`)[0].db} to kurviq_app;
    grant usage on schema public to kurviq_app;
    grant select, insert, update, delete on all tables in schema public to kurviq_app;
    grant usage, select on all sequences in schema public to kurviq_app;
    revoke all on schema_migrations from kurviq_app;
    grant select on schema_migrations to kurviq_app;
  `);
};
