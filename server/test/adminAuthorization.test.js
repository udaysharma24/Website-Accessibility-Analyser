import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizeSuperAdmin } from "../adminAuthorization.js";

function request(userId, user = {}) {
    return {
        session: {
            userId: String(userId),
            authenticated: true,
            authMethod: "password"
        },
        user: { id: Number(userId), verified: true, ...user }
    };
}

test("regular database roles cannot access administrator APIs", async () => {
    const calls = [];
    const access = await authorizeSuperAdmin({
        async query(sql, values) {
            calls.push({ sql, values });
            return { rows: [{ role: "user", verified: true }] };
        }
    }, request(42, { role: "super_admin" }));

    assert.equal(access.allowed, false);
    assert.equal(access.status, 403);
    assert.deepEqual(calls[0].values, ["42"]);
    assert.match(calls[0].sql, /SELECT role, verified FROM users/);
});

test("administrator authority follows the current database role, not the session role", async () => {
    const access = await authorizeSuperAdmin({
        async query(_sql, values) {
            assert.deepEqual(values, ["42"]);
            return { rows: [{ role: "super_admin", verified: true }] };
        }
    }, request(42, { role: "user" }));

    assert.deepEqual(access, { allowed: true, userId: "42" });
});

test("invalid canonical session identities cannot become administrators", async () => {
    let queries = 0;
    const access = await authorizeSuperAdmin({
        async query() {
            queries += 1;
            return { rows: [{ role: "super_admin", verified: true }] };
        }
    }, {
        session: { userId: "42", authenticated: true, authMethod: "password" },
        user: { id: 43, verified: true, role: "super_admin" }
    });

    assert.equal(access.allowed, false);
    assert.equal(access.status, 401);
    assert.equal(queries, 0);
});
