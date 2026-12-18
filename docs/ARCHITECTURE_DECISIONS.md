# Architecture decisions — RAWAJ foundation

## ADR-001: Separate API service and PostgreSQL

**Status:** Proposed baseline, subject to validation in staging.

The current product is a static Arabic RTL frontend. The first backend increment uses a separate Node.js 20+ / TypeScript API service with Fastify and PostgreSQL.

### Why
- Clear server-side trust boundary for authentication, entitlements, quotas, and AI provider credentials.
- PostgreSQL supports relational workspace membership and tenant-scoped records.
- Fastify provides a small service surface with schema-friendly TypeScript integration.

### Security constraints
- The browser must never receive AI provider or database credentials.
- Every tenant-owned API operation must validate authenticated membership server-side.
- Database access should use a least-privileged application role, not the schema owner.
- Tenant data access must use transaction-local context and PostgreSQL RLS as defense in depth.
- RLS is not a substitute for authorization. The API must derive user/workspace identity from verified server-side authentication, never trust raw IDs from request bodies.
- Production secrets, TLS, backups, and deployment configuration must be supplied through the chosen hosting environment.

### Deferred decisions
Authentication provider, hosting region/provider, billing provider, AI provider/model routing, object storage, and Android framework remain open until cost, availability, legal, and operational constraints are checked. No paid provider or account is assumed.

## ADR-002: Preserve the current frontend during backend foundation

**Status:** Accepted for initial implementation.

Keep the existing `index.html` prototype intact while the API and data model are established. Replace demo-only behavior incrementally through documented API contracts. Avoid a wholesale rewrite before real workflows and acceptance tests are agreed.

## ADR-003: Explicitly distinguish prototype behavior from live services

**Status:** Accepted.

A UI label, local calculation, sample response, or client-side plan selector must not be described as a production AI integration, subscription, social publishing connection, or server-enforced entitlement. Each feature becomes live only after backend implementation and tests prove it.
