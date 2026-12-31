import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { createCsrfProtection, createCsrfToken } from "../csrfProtection.js";
import { methodNotAllowed } from "../httpMethodGuard.js";
import { createRateLimiters, RATE_LIMIT_DEFAULTS, runLimiters } from "../rateLimits.js";

const testOrigin = "https://client.example";
const testSecret = "test-only-session-secret";

async function startTestServer(t, app) {
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
    }));
    return `http://127.0.0.1:${server.address().port}`;
}

function csrfTestApp() {
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use((req, _res, next) => {
        req.sessionID = "csrf-test-session";
        req.session = { csrfReady: true };
        next();
    });
    app.use(createCsrfProtection({
        allowedOrigins: new Set([testOrigin]),
        sessionSecret: testSecret
    }));
    app.get("/read", (_req, res) => res.json({ ok: true }));
    app.post("/mutate", (_req, res) => res.json({ ok: true }));
    return app;
}

test("rate-limit defaults are documented and configuration rejects unsafe values", () => {
    assert.match(RATE_LIMIT_DEFAULTS.login, /5 \/ 15 minutes/);
    assert.match(RATE_LIMIT_DEFAULTS.puppeteerScan, /user or guest session/);
    assert.throws(
        () => createRateLimiters({ RATE_LIMIT_SCAN_ACTOR_MAX: "0" }),
        /RATE_LIMIT_SCAN_ACTOR_MAX/
    );
    assert.throws(
        () => createRateLimiters({ RATE_LIMIT_SCAN_WINDOW_MS: "not-a-number" }),
        /RATE_LIMIT_SCAN_WINDOW_MS/
    );
});

test("rate limit responses include a structured 429 and Retry-After", async (t) => {
    const limiters = createRateLimiters({
        RATE_LIMIT_AUTH_WINDOW_MS: "60000",
        RATE_LIMIT_LOGIN_IP_MAX: "1"
    });
    const app = express();
    app.use(express.json());
    app.post("/login", ...limiters.login, (_req, res) => res.status(200).json({ ok: true }));
    const baseUrl = await startTestServer(t, app);

    const first = await fetch(`${baseUrl}/login`, { method: "POST", body: "{}" });
    const limited = await fetch(`${baseUrl}/login`, { method: "POST", body: "{}" });
    const payload = await limited.json();

    assert.equal(first.status, 200);
    assert.equal(limited.status, 429);
    assert.equal(payload.code, "RATE_LIMITED");
    assert.ok(Number(limited.headers.get("Retry-After")) >= 1);
    assert.ok(payload.retryAfterSeconds >= 1);
});

test("normalized account keys share a limit without exposing the email in keys", async (t) => {
    const limiters = createRateLimiters({
        RATE_LIMIT_AUTH_WINDOW_MS: "60000",
        RATE_LIMIT_LOGIN_IP_MAX: "10",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "1"
    });
    const app = express();
    app.use(express.json());
    app.post("/login", ...limiters.login, (_req, res) => res.status(200).end());
    const baseUrl = await startTestServer(t, app);

    const first = await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: " User@Example.com " })
    });
    const second = await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "user@example.com" })
    });

    assert.equal(first.status, 200);
    assert.equal(second.status, 429);
});

test("actor limits isolate guests by server session and combine authenticated sessions by user ID", async (t) => {
    const limiters = createRateLimiters({
        RATE_LIMIT_URL_WINDOW_MS: "60000",
        RATE_LIMIT_URL_IP_MAX: "10",
        RATE_LIMIT_URL_ACTOR_MAX: "1"
    });
    const app = express();
    app.use((req, _res, next) => {
        req.sessionID = req.get("X-Test-Session");
        const userId = req.get("X-Test-User");
        req.user = userId ? { id: userId } : undefined;
        next();
    });
    app.post("/url_input", ...limiters.urlSubmission, (_req, res) => res.status(200).end());
    const baseUrl = await startTestServer(t, app);
    const post = (session, user) => fetch(`${baseUrl}/url_input`, {
        method: "POST",
        headers: {
            "X-Test-Session": session,
            ...(user ? { "X-Test-User": user } : {})
        }
    });

    assert.equal((await post("guest-a")).status, 200);
    assert.equal((await post("guest-b")).status, 200);
    assert.equal((await post("guest-a")).status, 429);
    assert.equal((await post("user-session-a", "13")).status, 200);
    assert.equal((await post("user-session-b", "13")).status, 429);
});

test("CSRF requires an allowed Origin and a valid session-bound token on mutations", async (t) => {
    const app = csrfTestApp();
    const baseUrl = await startTestServer(t, app);
    const token = createCsrfToken("csrf-test-session", testSecret);
    const post = (headers = {}) => fetch(`${baseUrl}/mutate`, {
        method: "POST",
        headers: { Origin: testOrigin, ...headers }
    });

    const missingOrigin = await fetch(`${baseUrl}/mutate`, {
        method: "POST",
        headers: { "X-CSRF-Token": token }
    });
    const rejectedOrigin = await fetch(`${baseUrl}/mutate`, {
        method: "POST",
        headers: { Origin: "https://attacker.example", "X-CSRF-Token": token }
    });
    const missingToken = await post();
    const invalidToken = await post({ "X-CSRF-Token": `${token}x` });
    const validToken = await post({ "X-CSRF-Token": token });
    const validFormToken = await fetch(`${baseUrl}/mutate`, {
        method: "POST",
        headers: {
            Origin: testOrigin,
            "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({ csrfToken: token })
    });

    assert.equal(missingOrigin.status, 403);
    assert.equal((await missingOrigin.json()).code, "ORIGIN_REJECTED");
    assert.equal(rejectedOrigin.status, 403);
    assert.equal((await rejectedOrigin.json()).code, "ORIGIN_REJECTED");
    assert.equal(missingToken.status, 403);
    assert.equal((await missingToken.json()).code, "CSRF_TOKEN_INVALID");
    assert.equal(invalidToken.status, 403);
    assert.equal(validToken.status, 200);
    assert.equal(validFormToken.status, 200);
});

test("CSRF tokens are session-specific while safe GET requests remain available", async (t) => {
    const app = csrfTestApp();
    const baseUrl = await startTestServer(t, app);
    const read = await fetch(`${baseUrl}/read`);
    const wrongSessionToken = createCsrfToken("another-session", testSecret);
    const mutation = await fetch(`${baseUrl}/mutate`, {
        method: "POST",
        headers: { Origin: testOrigin, "X-CSRF-Token": wrongSessionToken }
    });

    assert.equal(read.status, 200);
    assert.equal(mutation.status, 403);
});

test("legacy GET scan handler returns 405 and advertises POST", async (t) => {
    const app = express();
    app.get("/analytics_back", methodNotAllowed(
        "POST",
        "Start an accessibility scan with POST /analytics_back."
    ));
    const baseUrl = await startTestServer(t, app);
    const response = await fetch(`${baseUrl}/analytics_back`);
    const body = await response.json();

    assert.equal(response.status, 405);
    assert.equal(response.headers.get("Allow"), "POST");
    assert.equal(body.code, "METHOD_NOT_ALLOWED");
});

test("pre-validation rejections do not consume post-validation audit quota", async (t) => {
    const limiters = createRateLimiters({
        RATE_LIMIT_URL_WINDOW_MS: "60000",
        RATE_LIMIT_URL_ABUSE_IP_MAX: "10",
        RATE_LIMIT_URL_ABUSE_ACTOR_MAX: "10",
        RATE_LIMIT_URL_IP_MAX: "5",
        RATE_LIMIT_URL_ACTOR_MAX: "1"
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.sessionID = "sess-a";
        req.user = { id: "17" };
        next();
    });
    app.post("/url_input", ...limiters.urlAbuse, async (req, res) => {
        if (!req.body?.valid) {
            return res.status(403).json({ code: "DOMAIN_NOT_APPROVED" });
        }
        const allowed = await runLimiters(limiters.urlSubmission, req, res);
        if (!allowed) return;
        return res.status(200).json({ ok: true });
    });
    const baseUrl = await startTestServer(t, app);
    const post = (valid) => fetch(`${baseUrl}/url_input`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ valid })
    });

    // Repeated rejected submissions must not burn the 1-per-window audit quota.
    assert.equal((await post(false)).status, 403);
    assert.equal((await post(false)).status, 403);
    assert.equal((await post(false)).status, 403);
    // First valid submission succeeds.
    assert.equal((await post(true)).status, 200);
    // Second valid submission hits the post-validation audit quota.
    assert.equal((await post(true)).status, 429);
});

test("two customers sharing an IP retain separate account-level quotas behind the proxy", async (t) => {
    const limiters = createRateLimiters({
        INTERNAL_PROXY_SECRET: "shared-proxy-secret",
        RATE_LIMIT_URL_WINDOW_MS: "60000",
        RATE_LIMIT_URL_IP_MAX: "4",
        RATE_LIMIT_URL_ACTOR_MAX: "1"
    });
    const app = express();
    app.use((req, _res, next) => {
        req.sessionID = req.get("X-Test-Session");
        req.user = { id: req.get("X-Test-User") };
        next();
    });
    app.post("/url_input", async (req, res) => {
        const allowed = await runLimiters(limiters.urlSubmission, req, res);
        if (!allowed) return;
        return res.status(200).end();
    });
    const baseUrl = await startTestServer(t, app);
    const post = (user, session) => fetch(`${baseUrl}/url_input`, {
        method: "POST",
        headers: {
            "X-IntelliAccess-Proxy-Secret": "shared-proxy-secret",
            "X-IntelliAccess-Client-IP": "203.0.113.25",
            "X-Test-User": user,
            "X-Test-Session": session
        }
    });

    assert.equal((await post("17", "s1")).status, 200);
    assert.equal((await post("18", "s2")).status, 200);
    assert.equal((await post("17", "s1")).status, 429);
    assert.equal((await post("18", "s2")).status, 429);
});

test("early abuse limiter stops repeated rejected floods", async (t) => {
    const limiters = createRateLimiters({
        RATE_LIMIT_URL_WINDOW_MS: "60000",
        RATE_LIMIT_URL_ABUSE_IP_MAX: "10",
        RATE_LIMIT_URL_ABUSE_ACTOR_MAX: "2"
    });
    const app = express();
    app.use((req, _res, next) => {
        req.sessionID = "flood-sess";
        next();
    });
    app.post("/url_input", ...limiters.urlAbuse, (_req, res) => {
        res.status(403).json({ code: "DOMAIN_NOT_APPROVED" });
    });
    const baseUrl = await startTestServer(t, app);
    const post = () => fetch(`${baseUrl}/url_input`, { method: "POST" });

    assert.equal((await post()).status, 403);
    assert.equal((await post()).status, 403);
    assert.equal((await post()).status, 429);
});

test("refundScanQuota restores scan allowance on infrastructure failure without refunding abuse limiter", async (t) => {
    const limiters = createRateLimiters({
        RATE_LIMIT_SCAN_WINDOW_MS: "60000",
        RATE_LIMIT_SCAN_ABUSE_IP_MAX: "10",
        RATE_LIMIT_SCAN_ABUSE_ACTOR_MAX: "3",
        RATE_LIMIT_SCAN_IP_MAX: "5",
        RATE_LIMIT_SCAN_ACTOR_MAX: "1"
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.sessionID = "infra-sess";
        req.user = { id: "42" };
        next();
    });
    app.post("/analytics_back", ...limiters.scanAbuse, async (req, res) => {
        const allowed = await runLimiters(limiters.scan, req, res);
        if (!allowed) return;
        if (req.body?.simulateInitFailure) {
            await limiters.refundScanQuota(req);
            return res.status(503).json({ code: "BROWSER_INIT_FAILED" });
        }
        return res.status(200).json({ ok: true });
    });
    const baseUrl = await startTestServer(t, app);
    const post = (simulateInitFailure) => fetch(`${baseUrl}/analytics_back`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ simulateInitFailure })
    });

    // Infrastructure failures refund scan quota so the customer still gets 1 real scan.
    assert.equal((await post(true)).status, 503);
    assert.equal((await post(false)).status, 200);
    // Second real scan is blocked by the 1-per-window scan quota.
    assert.equal((await post(false)).status, 429);
    // Abuse limiter still caps total calls (4th request rejected by scanAbuse at 3 max).
    assert.equal((await post(true)).status, 429);
});
