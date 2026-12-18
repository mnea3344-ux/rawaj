import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { pool } from "../db.js";

const uuidSchema = z.string().uuid();

export class WorkspaceAccessError extends Error {
  readonly statusCode = 403;
  constructor() {
    super("لا تملك صلاحية الوصول إلى مساحة العمل هذه.");
    this.name = "WorkspaceAccessError";
  }
}

export class DatabaseUnavailableError extends Error {
  readonly statusCode = 503;
  constructor() {
    super("خدمة قاعدة البيانات غير متاحة.");
    this.name = "DatabaseUnavailableError";
  }
}

/**
 * Runs work in a transaction whose RLS identity is derived from a verified
 * server-side session. Membership is checked before workspace context is set.
 * Never pass userId from an untrusted request body or query parameter.
 */
export async function withWorkspaceTransaction<T>(
  userId: string,
  workspaceId: string,
  work: (client: PoolClient, role: string) => Promise<T>,
  database: Pick<Pool, "connect"> | null = pool
): Promise<T> {
  const verifiedUserId = uuidSchema.parse(userId);
  const requestedWorkspaceId = uuidSchema.parse(workspaceId);
  if (!database) throw new DatabaseUnavailableError();

  const client = await database.connect();
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    // The memberships RLS policy permits a user to see only their own rows.
    await client.query(
      "SELECT set_config('app.current_user_id', $1, true)",
      [verifiedUserId]
    );

    const membership = await client.query<{ role: string }>(
      "SELECT role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 LIMIT 1",
      [requestedWorkspaceId, verifiedUserId]
    );

    const role = membership.rows[0]?.role;
    if (!role) throw new WorkspaceAccessError();

    // Only after membership is proven do tenant policies receive workspace context.
    await client.query(
      "SELECT set_config('app.current_workspace_id', $1, true)",
      [requestedWorkspaceId]
    );

    const result = await work(client, role);
    await client.query("COMMIT");
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original failure; the connection is released below.
      }
    }
    throw error;
  } finally {
    client.release();
  }
}
