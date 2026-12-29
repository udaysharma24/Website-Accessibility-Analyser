import assert from "node:assert/strict";
import { test } from "node:test";
import {
    authorizeAudit,
    getAuditOwnerId,
    getSessionIdentity
} from "../auditAuthorization.js";

function auditPool(audit) {
    return {
        async query(_sql, values) {
            return {
                rows: String(audit.id) === String(values[0]) ? [audit] : []
            };
        }
    };
}

test("native and Google sessions both use canonical users.id as audit owner", () => {
    for (const authMethod of ["password", "google"]) {
        const identity = getSessionIdentity({
            session: { userId: "17", authenticated: true, authMethod },
            user: { id: 17 }
        });
        assert.equal(identity.kind, "authenticated");
        assert.equal(getAuditOwnerId(identity), 17);
    }
});

test("guest audit creation has a null owner", () => {
    assert.equal(getAuditOwnerId({ kind: "guest" }), null);
});

test("an authenticated owner can access their audit", async () => {
    const req = {
        session: { userId: "17", authenticated: true, authMethod: "google" },
        user: { id: 17 }
    };
    const access = await authorizeAudit(
        auditPool({ id: 9, user_id: 17, url: "https://example.com" }),
        req,
        "9"
    );
    assert.equal(access.allowed, true);
});

test("cross-account audit access is concealed as not found", async () => {
    const req = {
        session: { userId: "17", authenticated: true, authMethod: "password" },
        user: { id: 17 }
    };
    const access = await authorizeAudit(
        auditPool({ id: 9, user_id: 18, url: "https://example.com" }),
        req,
        "9"
    );
    assert.equal(access.allowed, false);
    assert.equal(access.status, 404);
});

test("guests can access only anonymous audits bound to their current session", async () => {
    const req = { session: { guestAuditIds: ["9"] } };
    const access = await authorizeAudit(
        auditPool({ id: 9, user_id: null, url: "https://example.com" }),
        req,
        "9"
    );
    assert.equal(access.allowed, true);
});

test("historical anonymous audits are not accessible to a new guest session", async () => {
    const req = { session: { guestAuditIds: [] } };
    const access = await authorizeAudit(
        auditPool({ id: 9, user_id: null, url: "https://example.com" }),
        req,
        "9"
    );
    assert.equal(access.allowed, false);
    assert.equal(access.status, 404);
});

test("stale legacy authenticated sessions cannot fall back to guest access", async () => {
    const identity = getSessionIdentity({
        session: { userid: "113762412290130882428" }
    });
    assert.equal(identity.kind, "invalid");
    const access = await authorizeAudit(
        auditPool({ id: 9, user_id: null, url: "https://example.com" }),
        { session: { userid: "113762412290130882428", guestAuditIds: ["9"] } },
        "9"
    );
    assert.equal(access.status, 401);
});

test("an authenticated marker without a matching Passport user is invalid", () => {
    const identity = getSessionIdentity({
        session: { userId: "17", authenticated: true, authMethod: "password" }
    });
    assert.equal(identity.kind, "invalid");
});
