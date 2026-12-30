# Website-Accessibility-Analyser

This project aims to help developers identify accessibility violations and important bugs on their websites making it easier to improve and optimize their websites for all users.

We plan to provide a variety of Tools and features for comprehensive web analytics along with guidance on how users can fix the issues found.

Stay Tuned- More Updates are coming soon!!

## API security defaults

Credentialed state-changing API requests must include an allowed `Origin` and a session-bound CSRF token. Obtain a token with `GET /csrf-token` using credentials, then send it in the `X-CSRF-Token` header. Google OAuth callbacks remain GET requests protected by the existing single-use OAuth state. Email verification links open the frontend and submit the token with `POST /verify`; `GET /verify/:token` only redirects and does not verify an account.

Native email verification is independent of the registration session: a link can be opened on another device, where the frontend obtains a fresh CSRF token for that device before submitting the single-use verification token. Successful verification does not sign the user in. Registration redirects to `/verification-pending`; resend requests there require the account email and password and keep a generic response. Verification links expire after 24 hours. Configure `CLIENT_URL` (or `FRONTEND_URL`) to the frontend origin in production; local development defaults to `http://localhost:3000`, and the server fails to start in production if neither origin is configured.

Resend verification rotates the stored token only after Nodemailer reports an accepted recipient, so an SMTP rejection does not invalidate the previous link. SMTP acceptance does not guarantee final inbox delivery. Delivery failures return a generic service error and emit sanitized backend logs containing only the flow, whether credentials are configured, and safe SMTP error/response codes. A resend that is ineligible (for example, incorrect credentials, an already verified account, or a Google-only account) intentionally returns the generic response without sending mail.

Local development defaults to Gmail SMTP (`EMAIL_TRANSPORT=smtp`, `EMAIL`, and `EMAIL_PASS`). Render Free blocks outbound SMTP ports 25, 465, and 587, so production native registration and resend remain disabled unless `EMAIL_AUTH_ENABLED=true`, `EMAIL_TRANSPORT=emailjs`, and all four EmailJS settings (`EMAILJS_SERVICE_ID`, `EMAILJS_TEMPLATE_ID`, `EMAILJS_PUBLIC_KEY`, `EMAILJS_PRIVATE_KEY`) are configured. Production SMTP is explicitly blocked even if `EMAIL_AUTH_ENABLED=true`. If EmailJS is used for a low-volume restricted MVP, enable "Allow EmailJS API for non-browser applications" in EmailJS Account -> Security, create a template using `{{to_email}}` and `{{verification_link}}`, and note the free-tier limits (200 requests/month, EmailJS footer branding, and personal Gmail sender reputation/anti-spam constraints). Otherwise, leave `EMAIL_AUTH_ENABLED` unset or `false` to preserve Google OAuth and existing verified native logins.

The scan and AI API contracts are:

- `POST /analytics_back` with `{ "audit_id": "…" }` starts an authorized scan. The legacy GET returns 405.
- `GET /analytics_data?audit_id=…` only reads saved accessibility results.
- `POST /analytics/recommendations` with `{ "audit_id": "…" }` requests recommendations after ownership validation. The legacy analytics-data GET does not invoke AI.

Gemini recommendations use configurable stable models (`GEMINI_PRIMARY_MODEL`, defaulting to `gemini-3.5-flash-lite`, and `GEMINI_FALLBACK_MODEL`, defaulting to `gemini-3.1-flash-lite`; set `GEMINI_FALLBACK_MODEL=none` to disable fallback). Requests use structured JSON with the `{ issue, fix }` response schema, validate each field and output size before returning or caching, and enforce a 2-attempt limit within a 30-second total deadline. On transient `503`, `504`, or timeout errors, the backend switches immediately to the fallback model; HTTP `429` is not retried. If both models fail, the saved accessibility results remain available and the API returns `503 AI_RECOMMENDATIONS_UNAVAILABLE`.

## Administrator-approved accessibility scanning

Puppeteer + Axe scanning is disabled unless `SCANNER_ENABLED=true` is explicitly set. When enabled, configure `SCANNER_APPROVED_HOSTS` as a comma-separated list of exact DNS hostnames for globally approved demo targets (for example, `demo.example.com`). Wildcards, IP literals, ports, and path components are rejected. This environment list is separate from customer-specific database grants.

The backend starts an HTTP proxy bound only to `127.0.0.1` for readiness and creates a separate proxy with an immutable host policy for each scan. It validates each proxied destination, rejects private/reserved or mixed DNS answers, and pins outbound sockets to validated IPs. The `/features` endpoint advertises scanning only after the readiness proxy is listening and the approved-host configuration is valid. `SCANNER_EGRESS_PROXY_URL` is not used by this internal-proxy workflow.

For local testing, set both variables in the server process environment and use an administrator-approved public test site. Keep `SCANNER_ENABLED` unset or `false` in production until the scanner has passed security and operational review. The loopback proxy is not a host firewall: Render Free does not provide a network boundary that can guarantee Chromium has no direct-egress path, so this restricted scanner must not be represented as hard network isolation or unrestricted URL scanning.

## Super Admin and customer domain approvals

The additive schema migration `server/migrations/20261230_customer_domain_authorization.sql` adds the default `user`/`super_admin` role, customer-owned domain requests, target/resource authorization grants, and transactional administrator decision logs. Existing registration and Google OAuth flows do not accept or assign roles. The application does not run this migration automatically.

Before applying it, connect to the intended Neon database and check the `users.id` and `users.verified` column types, the primary/unique key on `users.id`, existing role/table/index names, and the migration history. For example:

```sql
SELECT column_name, data_type, udt_name, is_nullable
FROM information_schema.columns
WHERE table_schema = current_schema()
  AND table_name = 'users'
  AND column_name IN ('id', 'email', 'verified', 'role')
ORDER BY ordinal_position;

SELECT conname, contype
FROM pg_constraint
WHERE conrelid = 'users'::regclass
ORDER BY conname;

SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = current_schema()
  AND tablename IN (
    'users', 'customer_domain_requests', 'customer_domain_grants',
    'administrator_domain_audit_log'
  )
ORDER BY tablename, indexname;
```

Back up the target database, review the output, then apply the migration explicitly with `psql -v ON_ERROR_STOP=1 -f server/migrations/20261230_customer_domain_authorization.sql`. It is transactional and fails if `users.id` cannot be resolved. Do not apply it before the target schema and migration history are confirmed.

To promote an existing verified account after the migration, use a parameterized prepared statement in a SQL session; provide the chosen account's email at execution time, verify exactly one row is returned, and commit only then:

```sql
PREPARE promote_verified_super_admin(text) AS
    UPDATE users
       SET role = 'super_admin'
     WHERE id = (
         SELECT id
           FROM users
          WHERE lower(btrim(email)) = lower(btrim($1))
            AND verified IS TRUE
          FOR UPDATE
     )
       AND verified IS TRUE
    RETURNING id, email, role;

BEGIN;
EXECUTE promote_verified_super_admin('verified-account-email');
-- Commit only after confirming exactly one verified account was updated.
-- Otherwise ROLLBACK.
COMMIT;
DEALLOCATE promote_verified_super_admin;
```

Authenticated customers can use `GET /domain-requests` and `POST /domain-requests`; requests are private to the submitting user. Super Admin APIs are `GET /admin/domain-requests` and `POST /admin/domain-requests/:requestId/approve`, `/admin/domain-requests/:requestId/reject`, or `/admin/domain-requests/:requestId/revoke`. All state changes retain the global Origin/CSRF checks and use existing URL-submission or persistence rate limits. The admin decision transaction rechecks the current verified database role, updates request/grant state, and writes the audit row atomically. Approval requires the administrator's explicit manual confirmation plus an evidence/reference; it is not automated DNS ownership verification.

An approved `target` hostname can be a top-level page or redirect. A `resource` hostname can serve subresources but cannot become a top-level navigation target. A scan receives only a frozen snapshot of the current user's grants; environment demo hosts remain a separate global list and are not copied into customer grants. Each new scan reads grants from PostgreSQL, so a revocation blocks subsequent scans without a restart. A scan already in progress completes under its bounded snapshot policy and existing 90-second timeout; it cannot gain newly approved hosts mid-scan.

The Super Admin dashboard does not confer access to customer audit reports. Account-specific grants are not full organization/tenant isolation. Keep `SCANNER_ENABLED` disabled until the migration, account promotion, access checks, and operational review are complete. Render Free still lacks enforceable hard network isolation, so no loopback proxy can guarantee the absence of all Chromium direct-egress paths.

Rate limits use an in-memory Express store and reset when a process restarts. Defaults:

| Operation | Limit |
| --- | --- |
| CSRF token | 60 per IP / 15 minutes |
| Login | 15 per IP and 5 per normalized account / 15 minutes |
| Registration | 5 per IP and 3 per normalized account / hour |
| Verification email | 3 per IP and 3 per normalized account / hour |
| Verification token | 3 per IP and 5 per token / hour |
| Google OAuth initiation | 10 per IP / 15 minutes |
| URL submission | 10 per IP and 5 per user or guest session / 15 minutes |
| Browser scan | 10 per IP and 3 per user or guest session / hour |
| AI recommendations | 10 per IP and 3 per user or guest session / hour |
| Result persistence | 20 per IP and 10 per user or guest session / hour |
| Account reauthentication | 10 per IP and 5 per user / 15 minutes |

Limits can be overridden with `RATE_LIMIT_<NAME>_MAX` variables (for example, `RATE_LIMIT_SCAN_ACTOR_MAX`) and per-operation `RATE_LIMIT_<OPERATION>_WINDOW_MS` variables. Invalid values prevent server startup. In production, `req.ip` is derived through Express's one-hop trusted proxy setting; this assumes Render's ingress is the single trusted hop. Local development does not trust forwarded IP headers.

Production PostgreSQL connections require certificate validation. SSL-related parameters in a production `DB_URL` are removed before connecting so they cannot disable verification; local development retains its existing SSL behavior.

Raw scan reports and model-versioned AI recommendations are stored in the PostgreSQL `audit_reports` table. Reports are limited to 2 MiB each; this does not impose an aggregate retention quota, so monitor Neon Free storage and arrange retention before the database approaches its limit. Existing historical `audit_results` remain readable.

The rate-limit store and scan concurrency guard remain process-scoped and reset on restart. Multi-instance deployments need shared rate limiting and distributed scan coordination. Review and apply the manual migrations in order after inspecting the target schema: `20261228_auth_identity_unification.sql`, `20261229_verification_token_expiry.sql`, `20261230_durable_audit_reports.sql`, then `20261230_customer_domain_authorization.sql`. These migrations must be applied through an approved procedure; none is run automatically by the application.
