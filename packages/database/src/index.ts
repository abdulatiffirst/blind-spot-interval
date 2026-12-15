import "dotenv/config";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

const connectionString =
  process.env.DATABASE_URL ??
  "postgres://blindspot:blindspot@localhost:5432/blindspot";
const configuredPoolSize = Number(
  process.env.DATABASE_POOL_SIZE ?? (process.env.VERCEL ? "1" : "10"),
);
if (
  !Number.isInteger(configuredPoolSize) ||
  configuredPoolSize < 1 ||
  configuredPoolSize > 10
)
  throw new Error("DATABASE_POOL_SIZE must be an integer from 1 to 10");

const parsedDatabaseUrl = new URL(connectionString);
if (parsedDatabaseUrl.port === "6543")
  throw new Error(
    "Blind Spot Interval requires Supabase session-pooler mode on port 5432. The Calendar worker uses session advisory locks, and postgres.js pipelining is incompatible with Supavisor transaction mode.",
  );
const supabaseConnection =
  parsedDatabaseUrl.hostname.endsWith(".supabase.co") ||
  parsedDatabaseUrl.hostname.endsWith(".pooler.supabase.com");
const connectionOptions = {
  max: configuredPoolSize,
  idle_timeout: 20,
  connect_timeout: 10,
  prepare: true,
  ...(supabaseConnection ? { ssl: "require" as const } : {}),
  transform: { undefined: null } as const,
};

export const sql = postgres(connectionString, connectionOptions);
// Drizzle installs JSON pass-through serializers; keep its client separate from tagged SQL.
export const db = drizzle(
  postgres(connectionString, {
    ...connectionOptions,
    max: 1,
  }),
);
export type SQL = typeof sql;

export async function closeDatabase() {
  await Promise.all([sql.end(), db.$client.end()]);
}
