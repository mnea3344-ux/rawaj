# RAWAJ API

Initial backend foundation using Node.js 20+, TypeScript, Fastify, and PostgreSQL.

## Local setup

1. Install Node.js 20 or newer and PostgreSQL.
2. Copy `.env.example` to `.env` and set a local `DATABASE_URL`.
3. From this directory run `npm install`.
4. Run the SQL migration in `../../database/migrations/001_initial.sql` against your local database.
5. Run `npm run dev`.

Endpoints:
- `GET /health/live` — process liveness.
- `GET /health/ready` — readiness including PostgreSQL connectivity.

## Security status

This is a foundation, not a production-ready API. Authentication, authorization, tenant-scoped repositories, billing, and AI provider integration are intentionally not exposed as fake endpoints. They must be implemented and tested before accepting customer data. Configure TLS at the deployment edge and set an explicit production CORS origin and database TLS policy.
