# RAWAJ API contract — initial MVP

**Version:** draft 0.1  
**Status:** design contract; only health endpoints are implemented today.

All protected routes require a verified authenticated user and an active workspace membership. The server derives the user ID from the verified session/token, verifies workspace membership and role, and scopes all data access to that workspace. A browser-supplied `user_id`, role, plan, quota, or cost is never authoritative.

## Conventions

- Base path: `/api/v1`.
- JSON request and response bodies; UTF-8.
- UUID identifiers.
- UTC ISO-8601 timestamps.
- Validate every request body, path parameter, and query parameter.
- Return a stable error envelope: `{ "error": { "code": "...", "message": "..." } }`.
- Never return provider credentials, internal stack traces, or sensitive provider metadata.
- Use pagination with bounded page sizes; default 20, maximum 100.
- Use idempotency keys for billable generation and webhook operations.

## Planned endpoints

| Method | Path | Purpose | Status |
|---|---|---|---|
| GET | `/health/live` | Process liveness | Implemented |
| GET | `/health/ready` | Database readiness | Implemented |
| POST | `/auth/register` | Create account and initial workspace | Planned |
| POST | `/auth/login` | Authenticate and establish session | Planned |
| POST | `/auth/logout` | Revoke current session | Planned |
| POST | `/auth/password/forgot` | Start password recovery | Planned |
| POST | `/auth/password/reset` | Complete password recovery | Planned |
| GET | `/me` | Current user profile | Planned |
| GET/POST | `/workspaces` | List/create workspaces | Planned |
| GET/PATCH | `/workspaces/:id` | Read/update workspace | Planned |
| GET/POST | `/workspaces/:id/brands` | List/create brand profiles | Planned |
| GET/PATCH/DELETE | `/workspaces/:id/brands/:brandId` | Manage brand profile | Planned |
| GET/POST | `/workspaces/:id/projects` | List/create projects | Planned |
| GET/POST | `/workspaces/:id/content` | List/create saved content | Planned |
| POST | `/workspaces/:id/ai/text` | Generate text via server-side AI gateway | Planned |
| GET | `/workspaces/:id/usage` | Usage ledger and quota summary | Planned |

## Authorization model

- `owner`: full workspace control, ownership transfer, billing administration.
- `admin`: manage workspace settings, members, and content; cannot transfer ownership.
- `editor`: create/update brand content, projects, and generated content.
- `viewer`: read permitted workspace content only.

Authorization is enforced in API middleware/service functions and again by database row-level security. RLS context is set transaction-locally only after authentication and membership verification. The application database role must not own tenant tables and must not have `BYPASSRLS`.

## AI generation contract

A future generation request should include only user intent: tool type, prompt/input, optional brand profile ID, and optional idempotency key. The server:
1. validates workspace membership and feature entitlement;
2. loads the selected brand profile inside the authorized workspace;
3. checks per-user/workspace quotas and spend limits;
4. selects an approved provider/model server-side;
5. records provider/model/prompt version, token usage, and estimated cost;
6. stores the generated output in the same workspace;
7. returns a sanitized result and usage summary.

Do not accept model names, provider URLs, price, credit balance, or entitlement from the client as trusted values.

## Not implemented / not production ready

Authentication, refresh/session rotation, email delivery, authorization middleware, membership management, AI gateway, usage accounting, billing, uploads, and social integrations are not implemented yet. This document is a contract to implement against, not a claim that these routes already exist.
