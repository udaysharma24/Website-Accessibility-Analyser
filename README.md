# Website-Accessibility-Analyser

This project aims to help developers identify accessibility violations and important bugs on their websites making it easier to improve and optimize their websites for all users.

We plan to provide a variety of Tools and features for comprehensive web analytics along with guidance on how users can fix the issues found.

Stay Tuned- More Updates are coming soon!!

## API security defaults

Credentialed state-changing API requests must include an allowed `Origin` and a session-bound CSRF token. Obtain a token with `GET /csrf-token` using credentials, then send it in the `X-CSRF-Token` header. Google OAuth callbacks remain GET requests protected by the existing single-use OAuth state. Email verification links open the frontend and submit the token with `POST /verify`; `GET /verify/:token` only redirects and does not verify an account.

Native email verification is independent of the registration session: a link can be opened on another device, where the frontend obtains a fresh CSRF token for that device before submitting the single-use verification token. Successful verification does not sign the user in. Registration redirects to `/verification-pending`; resend requests there require the account email and password and keep a generic response. Verification links expire after 24 hours. Configure `CLIENT_URL` (or `FRONTEND_URL`) to the frontend origin in production; local development defaults to `http://localhost:3000`, and the server fails to start in production if neither origin is configured.

Resend verification rotates the stored token only after Nodemailer reports an accepted recipient, so an SMTP rejection does not invalidate the previous link. SMTP acceptance does not guarantee final inbox delivery. Delivery failures return a generic service error and emit sanitized backend logs containing only the flow, whether credentials are configured, and safe SMTP error/response codes. A resend that is ineligible (for example, incorrect credentials, an already verified account, or a Google-only account) intentionally returns the generic response without sending mail.

The current verification sender uses Gmail SMTP (`EMAIL` and `EMAIL_PASS`). Render Free blocks outbound SMTP ports 25, 465, and 587, so native registration email delivery is unavailable there until a suitable HTTPS email provider is configured. Do not use a free-webmail From address as a production substitute without validating its deliverability.

The scan and AI API contracts are:

- `POST /analytics_back` with `{ "audit_id": "…" }` starts an authorized scan. The legacy GET returns 405.
- `GET /analytics_data?audit_id=…` only reads saved accessibility results.
- `POST /analytics/recommendations` with `{ "audit_id": "…" }` requests recommendations after ownership validation. The legacy analytics-data GET does not invoke AI.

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

The rate-limit store and scan concurrency guard remain process-scoped and reset on restart. Multi-instance deployments need shared rate limiting and distributed scan coordination. Apply the manual migrations in order after inspecting the target schema: `20261228_auth_identity_unification.sql`, `20261229_verification_token_expiry.sql`, then `20261230_durable_audit_reports.sql`. These migrations must be reviewed and applied through an approved procedure; none is run automatically by the application.
