# RAWAJ — Initial Technical Audit & Delivery Roadmap
**Date:** 2026-12-18  
**Reviewed branch:** `main`  
**Review type:** Static repository review (not a penetration test)

## 1. Executive summary

The repository currently contains a polished, single-page Arabic RTL frontend prototype. It is a useful product demo, but it is not yet a production SaaS application. The current root contains only `index.html`, `PLAN.md`, and `README.md`. No backend, database migrations, authentication service, automated tests, deployment configuration, or Android application source was present in the reviewed root.

**Recommendation:** preserve the existing UI and build the product foundation in small, reviewable stages. Do not rewrite the frontend or advertise simulated functionality as live services.

## 2. Current-state assessment

| Capability | Finding | Status |
|---|---|---|
| Arabic RTL responsive interface | Present in `index.html` | Implemented (frontend) |
| Content tools/templates/calendar/dashboard | UI and client-side interactions are present | Prototype |
| Real AI generation | No backend/API integration found in the reviewed HTML | Missing |
| Persistent user data | No `localStorage`, `sessionStorage`, or persistence API found in reviewed HTML | Missing |
| Authentication and account recovery | No auth implementation found | Missing |
| Workspaces and tenant isolation | No backend/data model found | Missing |
| Subscription enforcement and billing | Plan/credits UI exists; no billing service found | Missing |
| Social platform publishing/analytics | No official platform API integration found | Missing |
| Backend/admin/monitoring | No backend source or operational configuration present | Missing |
| Android app | No Android project/source present | Missing |
| Automated tests/CI | No test or workflow files in repository root | Missing / verify repository-wide |

## 3. Technical and security observations

1. **No server trust boundary yet.** Client-side plan labels, credits, and feature access cannot enforce paid entitlements. All authorization, usage accounting, and billing state must be validated server-side.
2. **No secrets observed in the reviewed HTML.** This is a limited observation, not proof that the whole project or deployment contains no exposed credentials.
3. **Dynamic HTML sinks need careful review.** The page uses `innerHTML` in several rendering paths. Ensure every interpolated value is trusted or safely escaped; prefer `textContent` and DOM node creation for user-generated content. Add tests for stored/reflected XSS before accepting user content.
4. **Third-party scripts are loaded from a CDN.** Pin dependencies, assess the QR library, and add Subresource Integrity where supported, or self-host vetted assets.
5. **No server-side rate limiting or abuse controls exist yet.** Add per-user and per-workspace quotas, request throttling, spend limits, and audit logs with the AI gateway.
6. **Privacy and data lifecycle are not defined in code.** Before collecting customer content, define retention, deletion/export, consent, backup, and incident-response procedures.
7. **External integrations must use official APIs and approved scopes.** Never promise auto-publishing or analytics until provider permissions, app review, and API availability are verified.

## 4. Recommended production architecture

- **Frontend:** retain the current Arabic RTL experience; gradually split the single HTML file into reusable, typed modules after the backend contract is stable.
- **Backend:** a documented REST API (or typed RPC) with validation, centralized authorization, structured errors, and versioning.
- **Database:** PostgreSQL with migrations. Every tenant-owned row must carry a workspace/tenant identifier and be protected by server authorization; consider row-level security as defense in depth.
- **Authentication:** established identity provider or a mature framework; secure sessions, email verification, password reset, MFA option, and session revocation.
- **AI gateway:** server-only provider keys, model routing, prompt/version management, output validation, per-plan quotas, cost tracking, timeout/retry policy, and abuse monitoring.
- **File storage:** private object storage with signed, short-lived URLs, file-type/size validation, and malware scanning where appropriate.
- **Billing:** provider-backed subscriptions and verified webhooks; entitlements derived from server-verified subscription state. Never trust a price or plan supplied by the browser.
- **Operations:** CI checks, error monitoring, structured logs, backups with restore drills, secrets management, and environment separation.

## 5. Delivery roadmap and acceptance gates

### Phase 0 — Foundation
- Select backend/runtime, hosting, database, authentication, storage, and billing providers based on availability, cost, and regional constraints.
- Create architecture decision records, API conventions, environment templates, database migration workflow, CI, and staging environment.
- Define data classification, threat model, tenant boundaries, backup/restore, and deletion policy.

**Gate:** clean staging deployment; CI runs; no secrets in repository; documented architecture and threat model.

### Phase 1 — Real SaaS MVP
- Implement registration/login/recovery and secure sessions.
- Implement users, workspaces, memberships, roles, brand profiles, and tenant-scoped records.
- Persist saved content, projects, and calendar entries.
- Connect one real text-generation workflow through the server-side AI gateway.
- Add server-side quotas, usage ledger, cost controls, and clear failure states.

**Gate:** two test workspaces cannot read or modify each other's records; data survives logout/relogin; AI keys never reach the browser; quotas are enforced server-side; integration tests pass.

### Phase 2 — Monetization and admin
- Integrate subscription checkout and verified webhooks in test mode first.
- Add server-derived entitlements, cancellation and failed-payment handling.
- Build admin tools with strict role checks and audit logs.

**Gate:** webhook signature verification, idempotency, entitlement tests, and no client-side privilege escalation.

### Phase 3 — Design/media and integrations
- Add secure asset uploads, image/design workflows, and job processing.
- Integrate social networks only after official API access and required reviews are approved.
- Add analytics with explicit data provenance and platform limitations.

**Gate:** upload validation, access-control tests, job retries, provider compliance review.

### Phase 4 — Android
- Build a native-quality Android app (Flutter is a reasonable candidate) against the same backend contracts.
- Implement secure token storage, push notifications, upload/share flows, accessibility, and Play Billing compliance where required.

**Gate:** device testing, privacy disclosures, crash monitoring, and Play policy review.

### Phase 5 — Scale and advanced capabilities
- Teams, multi-brand workflows, video/audio, advanced analytics, iOS, and enterprise controls only after usage and unit economics justify them.

## 6. Immediate next engineering tasks

1. Add a backend service skeleton and health endpoint.
2. Add PostgreSQL schema/migrations for users, workspaces, memberships, brand profiles, projects, generated content, and usage ledger.
3. Implement authentication and tenant-scoped authorization before adding customer data.
4. Define API contracts for the existing frontend tools; replace demo-only handlers one workflow at a time.
5. Add automated tests for auth, tenant isolation, quotas, and XSS-safe rendering.
6. Add CI and a staging deployment before production credentials or customer data are introduced.

## 7. Scope and limitations

This report is based on the three files visible in the repository root on `main` at review time and static inspection of the HTML/JavaScript. It is not a full dependency audit, runtime test, penetration test, infrastructure review, or review of deployment secrets. Re-run the audit after backend and deployment code are added.
