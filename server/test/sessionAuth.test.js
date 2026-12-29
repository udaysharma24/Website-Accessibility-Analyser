import assert from "node:assert/strict";
import { test } from "node:test";
import { consumeOAuthState, issueOAuthState } from "../authUtils.js";
import { establishLoginSession } from "../sessionAuth.js";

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
