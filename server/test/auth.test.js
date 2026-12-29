import assert from "node:assert/strict";
import { test } from "node:test";
import { hashVerificationToken, normalizeEmail, verifyPasswordHash } from "../authUtils.js";

test("email normalization trims surrounding whitespace and ignores case", () => {
    assert.equal(normalizeEmail("  User.Name@Example.com  "), "user.name@example.com");
});

test("email normalization rejects missing or blank values", () => {
    assert.equal(normalizeEmail("   "), null);
    assert.equal(normalizeEmail(undefined), null);
});

test("verification tokens are stored as a one-way digest", () => {
    const rawToken = "single-use-email-token";
    const hash = hashVerificationToken(rawToken);
    assert.notEqual(hash, rawToken);
    assert.equal(hash, hashVerificationToken(rawToken));
    assert.equal(hash.length, 64);
    assert.throws(() => hashVerificationToken(""), /token is required/i);
});

test("NULL-password Google accounts never call bcrypt comparison", async () => {
    let comparisonCalled = false;
    const result = await verifyPasswordHash("attempt", null, async () => {
        comparisonCalled = true;
        return true;
    });
    assert.equal(result, false);
    assert.equal(comparisonCalled, false);
});

test("native password login delegates valid hashes to bcrypt comparison", async () => {
    let compared;
    const result = await verifyPasswordHash("current-password", "bcrypt-hash", async (...args) => {
        compared = args;
        return true;
    });
    assert.equal(result, true);
    assert.deepEqual(compared, ["current-password", "bcrypt-hash"]);
});
