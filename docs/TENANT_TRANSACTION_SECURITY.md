# Tenant transaction boundary

All workspace-owned API reads and writes must run through
`withWorkspaceTransaction`.

The helper starts a PostgreSQL transaction, sets the authenticated user ID
transaction-locally, checks that the user is a member of the requested
workspace, and only then sets the workspace ID used by row-level security.
The callback receives the transaction client and the verified membership role.

Security rules:
- Derive `userId` from a verified server-side session, never from request JSON,
  query parameters, or a client-controlled header.
- Do not use a pool-level `SET`; transaction-local `set_config(..., true)`
  prevents identity context leaking between pooled connections.
- Keep all tenant queries inside the callback and never retain the client.
- Use the returned role for server-side permission checks; do not trust a role
  sent by the browser.
- The application database role must not own tenant tables and must not have
  `BYPASSRLS`.

Automated tests cover membership ordering, denial, rollback, malformed UUIDs,
and fail-closed behavior. These are unit tests with a mocked PostgreSQL client;
a real PostgreSQL integration test and deployment-role verification are still
required before production.
