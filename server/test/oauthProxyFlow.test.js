import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import { consumeOAuthState, issueOAuthState } from "../authUtils.js";
import { createCsrfProtection, createCsrfToken } from "../csrfProtection.js";
import { createRateLimiters } from "../rateLimits.js";
import {
    destroySession,
    establishLoginSession,
    getSessionCookieClearOptions,
    getSessionCookieOptions
} from "../sessionAuth.js";
import {
    buildProxyResponseHeaders,
    buildUpstreamHeaders
} from "../../client/src/lib/proxyConfig.js";

const prodClientOrigin = "https://intelliaccess.vercel.app";
const sessionSecret = "mock-oauth-session-secret";
const proxySecret = "mock-internal-proxy-secret";

function createProxyHelper(backendOrigin) {
    return async function proxyCall(path, { method = "GET", headers = {}, body } = {}) {
        const upstreamHeaders = buildUpstreamHeaders(
            new Headers(headers),
            { INTERNAL_PROXY_SECRET: proxySecret }
        );
        const upstreamRes = await fetch(`${backendOrigin}${path}`, {
            method,
            headers: upstreamHeaders,
            body,
            redirect: "manual"
        });
        const responseHeaders = buildProxyResponseHeaders(upstreamRes.headers);
        const text = await upstreamRes.text();
        return {
            status: upstreamRes.status,
            headers: responseHeaders,
            cookies: responseHeaders.getSetCookie(),
            text
        };
    };
}

function cookiePair(setCookies) {
    return setCookies.map((c) => c.split(";")[0]).join("; ");
}

test("complete mocked Google sign-in and account-linking OAuth flows succeed through proxy with Secure SameSite=Lax cookies", async (t) => {
    const app = express();
    app.set("trust proxy", 1);
    // Simulate Render's HTTPS ingress setting X-Forwarded-Proto on the upstream hop
    app.use((req, _res, next) => {
        req.headers["x-forwarded-proto"] = "https";
        next();
    });
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    const store = new session.MemoryStore();
    app.use(session({
        store,
        secret: sessionSecret,
        resave: false,
        saveUninitialized: false,
        cookie: getSessionCookieOptions(true, {})
    }));
    // Minimal mock Passport logIn / logout mirroring Passport 0.7 regeneration semantics
    app.use((req, _res, next) => {
        req.logIn = (user, _opts, done) => {
            req.session.regenerate((err) => {
                if (err) return done(err);
                req.session.passport = { user: String(user.id) };
                req.user = user;
                done(null);
            });
        };
        req.logout = (_opts, done) => {
            delete req.user;
            if (req.session) delete req.session.passport;
            done(null);
        };
        next();
    });
    app.use(createCsrfProtection({
        allowedOrigins: new Set([prodClientOrigin]),
        sessionSecret
    }));

    const users = new Map([["17", { id: 17, username: "Customer", google_id: null, verified: true }]]);
    app.get("/csrf-token", (req, res) => {
        req.session.csrfReady = true;
        req.session.save(() => {
            res.json({ csrfToken: createCsrfToken(req.sessionID, sessionSecret) });
        });
    });
    app.post("/native-login", (req, res) => {
        establishLoginSession(req, users.get("17"), "password")
            .then(() => res.status(200).json({ ok: true }))
            .catch((e) => res.status(500).json({ error: e.message }));
    });
    app.get("/auth/google", (req, res) => {
        const state = issueOAuthState(req, "login");
        req.session.save(() => {
            res.redirect(302, `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(`${prodClientOrigin}/api/backend/auth/callback/google`)}`);
        });
    });
    app.post("/auth/link/reauth", (req, res) => {
        const linkToken = crypto.randomBytes(32).toString("hex");
        req.session.linkReauthAt = Date.now();
        req.session.linkIntentTokenHash = crypto.createHash("sha256").update(linkToken).digest("hex");
        req.session.save(() => res.status(200).json({ linkToken }));
    });
    app.post("/auth/google/link", (req, res) => {
        const expected = Buffer.from(req.session.linkIntentTokenHash || "", "hex");
        const supplied = crypto.createHash("sha256").update(String(req.body?.linkToken || "")).digest();
        if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
            return res.status(403).json({ code: "LINK_INTENT_INVALID" });
        }
        delete req.session.linkIntentTokenHash;
        const state = issueOAuthState(req, "link", req.session.userId);
        req.session.save(() => {
            res.redirect(302, `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`);
        });
    });
    app.get("/auth/callback/google", async (req, res) => {
        const flow = consumeOAuthState(req, req.query.state);
        if (!flow) {
            return res.redirect(302, `${prodClientOrigin}/login?oauth=state-invalid`);
        }
        if (flow.intent === "link") {
            if (req.session.userId !== flow.userId || req.session.authMethod !== "password") {
                return res.redirect(302, `${prodClientOrigin}/url_input?google_link=reauth-required`);
            }
            users.get(flow.userId).google_id = "113762412290130882428";
            req.session.save(() => {
                res.redirect(302, `${prodClientOrigin}/url_input?google_link=success`);
            });
            return;
        }
        await establishLoginSession(req, { id: 13, username: "Uday", verified: true }, "google");
        return res.redirect(302, `${prodClientOrigin}/url_input`);
    });
    app.get("/urlinput", (req, res) => {
        const authenticated = req.session?.authenticated === true && Boolean(req.session?.userId);
        res.json({
            authenticated,
            username: authenticated ? req.session.username : null,
            authMethod: authenticated ? req.session.authMethod : "guest",
            googleLinked: authenticated && Boolean(users.get(req.session.userId)?.google_id)
        });
    });
    app.post("/logout", async (req, res) => {
        await destroySession(req);
        res.clearCookie("connect.sid", getSessionCookieClearOptions(true, {}));
        res.status(204).end();
    });

    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const proxy = createProxyHelper(`http://127.0.0.1:${server.address().port}`);
    const httpsHeaders = { "X-Forwarded-Proto": "https" };

    // --- FLOW A: Google Sign-In ---
    const init = await proxy("/auth/google", { headers: httpsHeaders });
    assert.equal(init.status, 302);
    assert.match(init.cookies[0], /HttpOnly/i);
    assert.match(init.cookies[0], /Secure/i);
    assert.match(init.cookies[0], /SameSite=Lax/i);
    assert.match(init.cookies[0], /Path=\//i);
    assert.doesNotMatch(init.cookies[0], /Domain=/i);

    const initLocation = new URL(init.headers.get("location"));
    assert.equal(initLocation.searchParams.get("redirect_uri"), `${prodClientOrigin}/api/backend/auth/callback/google`);
    const state = initLocation.searchParams.get("state");
    const preAuthCookie = cookiePair(init.cookies);

    const callback = await proxy(`/auth/callback/google?code=mock-code&state=${encodeURIComponent(state)}`, {
        headers: { ...httpsHeaders, Cookie: preAuthCookie }
    });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get("location"), `${prodClientOrigin}/url_input`);
    const postAuthCookie = cookiePair(callback.cookies);
    assert.notEqual(postAuthCookie, preAuthCookie, "OAuth login must regenerate session ID");
    assert.match(callback.cookies[0], /Secure/i);
    assert.match(callback.cookies[0], /SameSite=Lax/i);

    // Authenticated session works with new cookie; old cookie is dead; state replay fails
    const sessionCheck = await proxy("/urlinput", { headers: { ...httpsHeaders, Cookie: postAuthCookie } });
    assert.deepEqual(JSON.parse(sessionCheck.text), {
        authenticated: true,
        username: "Uday",
        authMethod: "google",
        googleLinked: false
    });
    const oldCookieCheck = await proxy("/urlinput", { headers: { ...httpsHeaders, Cookie: preAuthCookie } });
    assert.equal(JSON.parse(oldCookieCheck.text).authenticated, false);
    const replayState = await proxy(`/auth/callback/google?code=mock&state=${encodeURIComponent(state)}`, {
        headers: { ...httpsHeaders, Cookie: postAuthCookie }
    });
    assert.equal(replayState.headers.get("location"), `${prodClientOrigin}/login?oauth=state-invalid`);

    // Logout clears cookie with matching Secure, HttpOnly, SameSite=Lax, Path=/
    const csrf1 = await proxy("/csrf-token", { headers: { ...httpsHeaders, Cookie: postAuthCookie } });
    const csrfToken1 = JSON.parse(csrf1.text).csrfToken;
    const logoutRes = await proxy("/logout", {
        method: "POST",
        headers: {
            ...httpsHeaders,
            Origin: prodClientOrigin,
            Cookie: postAuthCookie,
            "X-CSRF-Token": csrfToken1
        }
    });
    assert.equal(logoutRes.status, 204);
    assert.match(logoutRes.cookies[0], /HttpOnly/i);
    assert.match(logoutRes.cookies[0], /Secure/i);
    assert.match(logoutRes.cookies[0], /SameSite=Lax/i);
    assert.match(logoutRes.cookies[0], /Path=\//i);

    // --- FLOW B: Google Account Linking ---
    const csrf2 = await proxy("/csrf-token", { headers: httpsHeaders });
    const csrfToken2 = JSON.parse(csrf2.text).csrfToken;
    let userCookie = cookiePair(csrf2.cookies);

    const nativeLogin = await proxy("/native-login", {
        method: "POST",
        headers: { ...httpsHeaders, Origin: prodClientOrigin, Cookie: userCookie, "X-CSRF-Token": csrfToken2 }
    });
    assert.equal(nativeLogin.status, 200);
    userCookie = cookiePair(nativeLogin.cookies);

    const csrf3 = await proxy("/csrf-token", { headers: { ...httpsHeaders, Cookie: userCookie } });
    const csrfToken3 = JSON.parse(csrf3.text).csrfToken;
    const reauth = await proxy("/auth/link/reauth", {
        method: "POST",
        headers: { ...httpsHeaders, Origin: prodClientOrigin, Cookie: userCookie, "X-CSRF-Token": csrfToken3 }
    });
    const { linkToken } = JSON.parse(reauth.text);

    const linkStart = await proxy("/auth/google/link", {
        method: "POST",
        headers: {
            ...httpsHeaders,
            Origin: prodClientOrigin,
            Cookie: userCookie,
            "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({ linkToken, csrfToken: csrfToken3 })
    });
    assert.equal(linkStart.status, 302);
    const linkState = new URL(linkStart.headers.get("location")).searchParams.get("state");

    const linkCallback = await proxy(`/auth/callback/google?code=mock&state=${encodeURIComponent(linkState)}`, {
        headers: { ...httpsHeaders, Cookie: userCookie }
    });
    assert.equal(linkCallback.status, 302);
    assert.equal(linkCallback.headers.get("location"), `${prodClientOrigin}/url_input?google_link=success`);

    const linkedCheck = await proxy("/urlinput", { headers: { ...httpsHeaders, Cookie: userCookie } });
    assert.equal(JSON.parse(linkedCheck.text).googleLinked, true);
});

test("rate limits behind Vercel isolate unrelated customers only with valid INTERNAL_PROXY_SECRET", async (t) => {
    const limiters = createRateLimiters({
        INTERNAL_PROXY_SECRET: proxySecret,
        RATE_LIMIT_AUTH_WINDOW_MS: "60000",
        RATE_LIMIT_LOGIN_IP_MAX: "1",
        RATE_LIMIT_LOGIN_ACCOUNT_MAX: "10"
    });
    const app = express();
    app.set("trust proxy", 1);
    app.post("/login", ...limiters.login, (_req, res) => res.status(200).end());
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // Valid proxy secret: two distinct clients share the same loopback socket IP yet have separate buckets
    assert.equal((await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "X-IntelliAccess-Proxy-Secret": proxySecret, "X-IntelliAccess-Client-IP": "203.0.113.1" }
    })).status, 200);
    assert.equal((await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "X-IntelliAccess-Proxy-Secret": proxySecret, "X-IntelliAccess-Client-IP": "203.0.113.2" }
    })).status, 200);
    assert.equal((await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "X-IntelliAccess-Proxy-Secret": proxySecret, "X-IntelliAccess-Client-IP": "203.0.113.1" }
    })).status, 429);

    // Spoofed/missing secret: X-IntelliAccess-Client-IP MUST be ignored (falls back to req.ip 127.0.0.1)
    assert.equal((await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "X-IntelliAccess-Proxy-Secret": "wrong-secret", "X-IntelliAccess-Client-IP": "198.51.100.1" }
    })).status, 200);
    assert.equal((await fetch(`${baseUrl}/login`, {
        method: "POST",
        headers: { "X-IntelliAccess-Proxy-Secret": "wrong-secret", "X-IntelliAccess-Client-IP": "198.51.100.2" }
    })).status, 429);
});
