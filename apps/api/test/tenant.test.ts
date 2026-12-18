import test from "node:test";
import assert from "node:assert/strict";
import type { Pool, PoolClient, QueryResult } from "pg";
import {
  DatabaseUnavailableError,
  WorkspaceAccessError,
  withWorkspaceTransaction
} from "../src/tenant/with-workspace-transaction.js";

const userId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";

function fakeDatabase(role: string | null = "editor") {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  let released = false;
  const client = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      if (sql.startsWith("SELECT role")) {
        return { rows: role ? [{ role }] : [], rowCount: role ? 1 : 0 } as QueryResult<{ role: string }>;
      }
      return { rows: [], rowCount: 1 } as QueryResult;
    },
    release() { released = true; }
  };
  return {
    calls,
    get released() { return released; },
    database: { connect: async () => client as unknown as PoolClient } as Pick<Pool, "connect">
  };
}

test("verifies membership before setting tenant workspace context", async () => {
  const fake = fakeDatabase("admin");
  const value = await withWorkspaceTransaction(
    userId,
    workspaceId,
    async (_client, role) => role,
    fake.database
  );
  assert.equal(value, "admin");
  const sql = fake.calls.map((call) => call.sql);
  assert.ok(sql.indexOf("SELECT role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 LIMIT 1") <
    sql.indexOf("SELECT set_config('app.current_workspace_id', $1, true)"));
  assert.deepEqual(fake.calls[2]?.values, [workspaceId, userId]);
  assert.equal(sql.at(-1), "COMMIT");
  assert.equal(fake.released, true);
});

test("rejects a user without membership and rolls back", async () => {
  const fake = fakeDatabase(null);
  await assert.rejects(
    withWorkspaceTransaction(userId, workspaceId, async () => "must not run", fake.database),
    WorkspaceAccessError
  );
  assert.equal(fake.calls.some((call) => call.sql.includes("app.current_workspace_id")), false);
  assert.equal(fake.calls.at(-1)?.sql, "ROLLBACK");
  assert.equal(fake.released, true);
});

test("rolls back when tenant work fails", async () => {
  const fake = fakeDatabase("editor");
  await assert.rejects(
    withWorkspaceTransaction(userId, workspaceId, async () => { throw new Error("failure"); }, fake.database),
    /failure/
  );
  assert.equal(fake.calls.at(-1)?.sql, "ROLLBACK");
  assert.equal(fake.released, true);
});

test("rejects malformed identity values before acquiring a connection", async () => {
  let connected = false;
  const database = { connect: async () => { connected = true; throw new Error("unexpected"); } };
  await assert.rejects(
    withWorkspaceTransaction("not-a-uuid", workspaceId, async () => true, database as Pick<Pool, "connect">),
    /Invalid uuid/
  );
  assert.equal(connected, false);
});

test("fails closed when no database is configured", async () => {
  await assert.rejects(
    withWorkspaceTransaction(userId, workspaceId, async () => true, null),
    DatabaseUnavailableError
  );
});
