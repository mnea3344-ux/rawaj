import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export const pool = config.DATABASE_URL
  ? new Pool({
      connectionString: config.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      // Configure ssl explicitly in production according to the selected database host.
    })
  : null;

pool?.on("error", (error) => {
  // Do not log connection strings or credentials.
  console.error("Unexpected idle PostgreSQL client error", error.message);
});

export async function checkDatabase(): Promise<boolean> {
  if (!pool) return false;
  const result = await pool.query("SELECT 1");
  return result.rowCount === 1;
}
