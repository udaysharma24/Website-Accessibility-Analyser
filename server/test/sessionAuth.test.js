import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import { consumeOAuthState, issueOAuthState } from "../authUtils.js";
import { authorizeSuperAdmin } from "../adminAuthorization.js";
import { getSessionIdentity } from "../auditAuthorization.js";
import {
    destroySession,
    establishLoginSession,
    getSessionCookieClearOptions,
    transitionToGuestSession
} from "../sessionAuth.js";

test("login session regeneration retains only canonical identity data", async () => {
    const req = {
        session: { audit_id: 44, url: "https://old.example", guestAuditIds: ["44"] },
        logIn(_user, _options, callback) {
            this.session = {
                passport: { user: "23" },
                save(done) {
                    this.saved = true;
                    done();
                }
            };
            callback(null);
        }
    };
    await establishLoginSession(req, { id: 23, username: "Native", email: "private@example.com" }, "password");
    assert.equal(req.session.passport.user, "23");
    assert.equal(req.session.userId, "23");
    assert.equal(req.session.authenticated, true);
    assert.equal(req.session.authMethod, "password");
    assert.equal(req.session.username, "Native");
    assert.equal(req.session.saved, true);
    assert.equal("audit_id" in req.session, false);
    assert.equal("url" in req.session, false);
    assert.equal("email" in req.session, false);
});

test("OAuth state is single-use and bound to the session flow", () => {
    const reauthenticatedAt = Date.now();
    const req = { session: { linkReauthAt: reauthenticatedAt } };
    const state = issueOAuthState(req, "link", "23");
    const flow = consumeOAuthState(req, state);
    assert.equal(flow.intent, "link");
    assert.equal(flow.userId, "23");
    assert.equal(flow.reauthenticatedAt, reauthenticatedAt);
    assert.equal(req.session.linkReauthAt, undefined);
    assert.equal(consumeOAuthState(req, state), null);
});

test("expired or substituted OAuth state is rejected", () => {
    const req = { session: {} };
    const state = issueOAuthState(req, "login");
    assert.equal(consumeOAuthState(req, "substituted-state"), null);
    const anotherState = issueOAuthState(req, "login");
    assert.equal(consumeOAuthState(req, anotherState, Date.now() + 11 * 60 * 1000), null);
});

test("logout cookie clearing matches production and development session cookie attributes", () => {
    assert.deepEqual(getSessionCookieClearOptions(true, {}), {
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "lax"
    });
    assert.deepEqual(getSessionCookieClearOptions(true, { SESSION_COOKIE_SAMESITE: "none" }), {
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "none"
    });
    assert.deepEqual(getSessionCookieClearOptions(false, {}), {
        path: "/",
        httpOnly: true,
        secure: false,
        sameSite: "lax"
    });
    assert.throws(
        () => getSessionCookieClearOptions(true, { SESSION_COOKIE_SAMESITE: "invalid" }),
        /SESSION_COOKIE_SAMESITE/
    );
});

test("destroySession logs out Passport, destroys session, and propagates store failures", async () => {
    const events = [];
    const req = {
        user: { id: 13, role: "super_admin" },
        logout(options, done) {
            events.push({ step: "logout", keepSessionInfo: options.keepSessionInfo });
            done(null);
        },
        session: {
            passport: { user: "13" },
            destroy(done) {
                events.push({ step: "destroy" });
                done(null);
            }
        }
    };
    await destroySession(req);
    assert.equal(req.user, undefined);
    assert.deepEqual(events, [
        { step: "logout", keepSessionInfo: true },
        { step: "destroy" }
    ]);

    await assert.rejects(
        destroySession({
            user: { id: 13 },
            logout(_options, done) { done(null); },
            session: {
                destroy(done) { done(new Error("store unavailable")); }
            }
        }),
        /store unavailable/
    );
});

test("transitionToGuestSession preserves anonymous guest sessions and strips authenticated sessions", async () => {
    const guestReq = {
        session: { guestAuditIds: ["101"], guestMode: true }
    };
    assert.deepEqual(await transitionToGuestSession(guestReq), { transitioned: false });
    assert.deepEqual(guestReq.session.guestAuditIds, ["101"]);

    const events = [];
    const authReq = {
        user: { id: 13, role: "super_admin" },
        logout(options, done) {
            events.push("logout");
            assert.equal(options.keepSessionInfo, true);
            done(null);
        },
        session: {
            userId: "13",
            authenticated: true,
            authMethod: "password",
            username: "Uday",
            passport: { user: "13" },
            audit_id: 99,
            guestAuditIds: ["99"],
            regenerate(done) {
                events.push("regenerate");
                authReq.session = {
                    save(saveDone) {
                        events.push("save");
                        saveDone(null);
                    }
                };
                done(null);
            }
        }
    };
    assert.deepEqual(await transitionToGuestSession(authReq), { transitioned: true });
    assert.deepEqual(events, ["logout", "regenerate", "save"]);
    assert.equal(authReq.user, undefined);
    assert.equal(authReq.session.guestMode, true);
    assert.equal(authReq.session.userId, undefined);
    assert.equal(authReq.session.authenticated, undefined);
    assert.equal(authReq.session.passport, undefined);
    assert.equal(authReq.session.guestAuditIds, undefined);
    assert.equal(getSessionIdentity(authReq).kind, "guest");
});

test("old authenticated session cannot be reused after logout or guest transition and Super Admin is denied", async () => {
    const store = new session.MemoryStore();
    const pool = {
        async query() {
            return { rows: [{ role: "super_admin", verified: true }] };
        }
    };
    const app = express();
    app.use(session({
        store,
        secret: "test-session-secret",
        resave: false,
        saveUninitialized: false,
        cookie: {
            httpOnly: true,
            secure: false,
            sameSite: "lax"
        }
    }));
    app.post("/test-login", (req, res) => {
        req.session.userId = "13";
        req.session.authenticated = true;
        req.session.authMethod = "password";
        req.session.username = "Uday";
        req.user = { id: 13, verified: true, role: "super_admin" };
        req.session.save(() => res.status(200).end());
    });
    app.post("/logout", async (req, res) => {
        await destroySession(req);
        res.clearCookie("connect.sid", getSessionCookieClearOptions(false));
        res.status(204).end();
    });
    app.post("/auth/guest", async (req, res) => {
        const result = await transitionToGuestSession(req);
        res.status(200).json({ authenticated: false, authMethod: "guest", ...result });
    });
    app.get("/admin-check", async (req, res) => {
        if (req.session?.userId === "13" && req.session?.authenticated) {
            req.user = { id: 13, verified: true, role: "super_admin" };
        }
        const access = await authorizeSuperAdmin(pool, req);
        res.status(access.allowed ? 200 : access.status).json(access);
    });

    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
        // 1. Logout invalidates old session cookie and denies Super Admin reuse
        const login1 = await fetch(`${baseUrl}/test-login`, { method: "POST" });
        const adminCookie1 = login1.headers.get("set-cookie").split(";")[0];
        assert.equal(
            (await fetch(`${baseUrl}/admin-check`, { headers: { Cookie: adminCookie1 } })).status,
            200
        );
        const logoutRes = await fetch(`${baseUrl}/logout`, {
            method: "POST",
            headers: { Cookie: adminCookie1 }
        });
        assert.equal(logoutRes.status, 204);
        assert.match(logoutRes.headers.get("set-cookie") || "", /HttpOnly/i);
        assert.equal(
            (await fetch(`${baseUrl}/admin-check`, { headers: { Cookie: adminCookie1 } })).status,
            401
        );

        // 2. Authenticated-to-guest transition rotates cookie and invalidates old session
        const login2 = await fetch(`${baseUrl}/test-login`, { method: "POST" });
        const adminCookie2 = login2.headers.get("set-cookie").split(";")[0];
        const guestRes = await fetch(`${baseUrl}/auth/guest`, {
            method: "POST",
            headers: { Cookie: adminCookie2 }
        });
        assert.equal(guestRes.status, 200);
        const guestBody = await guestRes.json();
        assert.equal(guestBody.transitioned, true);
        const guestCookie = guestRes.headers.get("set-cookie").split(";")[0];
        assert.notEqual(guestCookie, adminCookie2);
        assert.equal(
            (await fetch(`${baseUrl}/admin-check`, { headers: { Cookie: adminCookie2 } })).status,
            401
        );
        assert.equal(
            (await fetch(`${baseUrl}/admin-check`, { headers: { Cookie: guestCookie } })).status,
            401
        );
    } finally {
        server.close();
        await once(server, "close");
    }
});

test("universal logout handles regular users, Google-authenticated users, and guests uniformly", async () => {
    const cases = [
        { user: { id: 21, role: "user" }, authMethod: "password", passportUser: "21" },
        { user: { id: 22, role: "user", google_id: "113762412290130882428" }, authMethod: "google", passportUser: "22" },
        { user: undefined, authMethod: undefined, passportUser: undefined, guestAuditIds: ["88"] }
    ];

    for (const item of cases) {
        let destroyed = false;
        let loggedOut = false;
        const req = {
            user: item.user,
            logout(options, done) {
                loggedOut = true;
                assert.equal(options.keepSessionInfo, true);
                done(null);
            },
            session: {
                ...(item.passportUser ? { passport: { user: item.passportUser } } : {}),
                ...(item.user ? { userId: String(item.user.id), authenticated: true, authMethod: item.authMethod } : {}),
                ...(item.guestAuditIds ? { guestAuditIds: item.guestAuditIds } : {}),
                destroy(done) {
                    destroyed = true;
                    done(null);
                }
            }
        };
        await destroySession(req);
        assert.equal(loggedOut, true);
        assert.equal(destroyed, true);
        assert.equal(req.user, undefined);
    }
});
