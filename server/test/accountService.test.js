import assert from "node:assert/strict";
import { test } from "node:test";
import {
    authenticateVerificationResend,
    AccountServiceError,
    consumeNativeVerificationToken,
    deliverThenRotateNativeVerificationToken,
    getGoogleIdentity,
    linkGoogleAccount,
    registerNativeAccount,
    resolveExistingAccountForRegistration,
    rotateNativeVerificationToken,
    resolveGoogleAccount
} from "../accountService.js";
import { hashVerificationToken } from "../authUtils.js";

const largeGoogleSubject = "113762412290130882428";

class MemoryPool {
    constructor(users = [], legacyGoogleUsers = []) {
        this.users = users;
        this.legacyGoogleUsers = legacyGoogleUsers;
        this.nextId = Math.max(0, ...users.map((user) => user.id)) + 1;
    }

    async query(sql, values = []) {
        if (sql.includes("SELECT id, username, email, google_id, verified FROM users WHERE google_id")) {
            return { rows: this.users.filter((user) => user.google_id === values[0]) };
        }
        if (sql.includes("SELECT displayname FROM googleusers")) {
            return {
                rows: this.legacyGoogleUsers
                    .filter((user) => user.google_id === values[0])
                    .map((user) => ({ displayname: user.displayname }))
            };
        }
        if (sql.includes("has_password") && sql.includes("lower(btrim(email))")) {
            const email = values[0];
            return {
                rows: this.users
                    .filter((user) => user.email.trim().toLowerCase() === email)
                    .map((user) => ({ ...user, has_password: typeof user.password === "string" }))
            };
        }
        if (sql.includes("SELECT id FROM users WHERE lower(btrim(email))")) {
            return {
                rows: this.users
                    .filter((user) => user.email.trim().toLowerCase() === values[0])
                    .map(({ id }) => ({ id }))
            };
        }
        if (sql.includes("INSERT INTO users (username, email, password, google_id")) {
            const [username, email, googleId] = values;
            if (this.users.some((user) => user.google_id === googleId
                || user.email.trim().toLowerCase() === email)) {
                const error = new Error("unique violation");
                error.code = "23505";
                throw error;
            }
            const user = {
                id: this.nextId++,
                username,
                email,
                password: null,
                google_id: googleId,
                verified: true,
                verify_token: null
            };
            this.users.push(user);
            const { id, username: createdUsername, email: createdEmail, google_id, verified } = user;
            return { rows: [{ id, username: createdUsername, email: createdEmail, google_id, verified }] };
        }
        if (sql.includes("INSERT INTO users (") && sql.includes("verify_token_expires_at")) {
            const [
                username,
                email,
                password,
                verificationTokenHash,
                verificationTokenExpiresAt
            ] = values;
            if (this.users.some((user) => user.email.trim().toLowerCase() === email)) {
                const error = new Error("unique violation");
                error.code = "23505";
                throw error;
            }
            const user = {
                id: this.nextId++,
                username,
                email,
                password,
                google_id: null,
                verified: false,
                verify_token: verificationTokenHash,
                verify_token_expires_at: verificationTokenExpiresAt
            };
            this.users.push(user);
            const { id, username: createdUsername, email: createdEmail, verified } = user;
            return { rows: [{ id, username: createdUsername, email: createdEmail, verified }] };
        }
        if (sql.includes("UPDATE users") && sql.includes("SET google_id")) {
            const [googleId, userId, email] = values;
            if (this.users.some((user) => user.google_id === googleId
                && String(user.id) !== String(userId))) {
                const error = new Error("unique violation");
                error.code = "23505";
                throw error;
            }
            const user = this.users.find((candidate) => String(candidate.id) === String(userId));
            if (!user || user.google_id !== null || !user.password || !user.verified
                || user.email.trim().toLowerCase() !== email) {
                return { rows: [] };
            }
            user.google_id = googleId;
            const { id, username, email: userEmail, google_id, verified } = user;
            return { rows: [{ id, username, email: userEmail, google_id, verified }] };
        }
        if (sql.includes("SELECT id, google_id, email FROM users")) {
            return {
                rows: this.users
                    .filter((user) => String(user.id) === String(values[0]))
                    .map(({ id, google_id, email }) => ({ id, google_id, email }))
            };
        }
        throw new Error(`Unexpected SQL in test fake: ${sql}`);
    }
}

function googleProfile(overrides = {}) {
    return {
        sub: largeGoogleSubject,
        email: "  User@Example.com ",
        email_verified: true,
        displayName: "Example User",
        ...overrides
    };
}

test("Google subject remains an exact string larger than INTEGER and BIGINT", () => {
    const identity = getGoogleIdentity(googleProfile());
    assert.equal(identity.subject, largeGoogleSubject);
    assert.equal(typeof identity.subject, "string");
    assert.equal(identity.email, "user@example.com");
});

test("public native registration ignores administrator role input", async () => {
    const statements = [];
    const pool = {
        async query(sql) {
            statements.push(sql);
            return sql.startsWith("SELECT")
                ? { rows: [] }
                : { rows: [{ id: 1, username: "customer", email: "customer@example.com", verified: false }] };
        }
    };
    const created = await registerNativeAccount(pool, {
        username: "customer",
        email: "customer@example.com",
        passwordHash: "hashed-password",
        verificationTokenHash: "token-hash",
        verificationTokenExpiresAt: new Date(),
        role: "super_admin"
    });

    const insert = statements.find((sql) => sql.includes("INSERT INTO users"));
    assert.match(insert, /verify_token_expires_at/);
    assert.doesNotMatch(insert, /\brole\b/i);
    assert.equal(created.id, 1);
});

test("Google OAuth profile data cannot assign an administrator role", async () => {
    const pool = new MemoryPool();
    const account = await resolveGoogleAccount(
        pool,
        getGoogleIdentity(googleProfile({ role: "super_admin" }))
    );

    assert.equal(account.id, 1);
    assert.equal(pool.users[0].role, undefined);
});

test("Google accounts without a verified email are rejected", () => {
    const identity = getGoogleIdentity(googleProfile({ email_verified: false }));
    return assert.rejects(
        resolveGoogleAccount(new MemoryPool(), identity),
        (error) => error.code === "GOOGLE_EMAIL_UNVERIFIED"
    );
});

test("Google-only account provisioning stores a null password and provider subject", async () => {
    const pool = new MemoryPool();
    const identity = getGoogleIdentity(googleProfile());
    const user = await resolveGoogleAccount(pool, identity);
    assert.equal(user.id, 1);
    assert.equal(user.google_id, largeGoogleSubject);
    assert.equal(user.verified, true);
    assert.equal(pool.users[0].password, null);
});

test("an existing linked Google identity resolves to its canonical users.id", async () => {
    const pool = new MemoryPool([{
        id: 21,
        username: "Existing",
        email: "user@example.com",
        google_id: largeGoogleSubject,
        verified: true
    }]);
    const user = await resolveGoogleAccount(pool, getGoogleIdentity(googleProfile()));
    assert.equal(user.id, 21);
});

test("an existing linked subject resolves before email verification is required", async () => {
    const pool = new MemoryPool([{
        id: 22,
        username: "Existing",
        email: "user@example.com",
        google_id: largeGoogleSubject,
        verified: true
    }]);
    const identity = getGoogleIdentity(googleProfile({ email_verified: false }));
    const user = await resolveGoogleAccount(pool, identity);
    assert.equal(user.id, 22);
});

test("an overlapping native email requires explicit linking", async () => {
    const pool = new MemoryPool([{
        id: 2,
        username: "Native",
        email: "user@example.com",
        password: "hash",
        google_id: null,
        verified: true
    }]);
    await assert.rejects(
        resolveGoogleAccount(pool, getGoogleIdentity(googleProfile())),
        (error) => error.code === "GOOGLE_LINK_REQUIRED"
    );
    assert.equal(pool.users[0].google_id, null);
});

test("a different Google identity cannot claim an existing Google-only email", async () => {
    const pool = new MemoryPool([{
        id: 8,
        username: "Existing Google",
        email: "user@example.com",
        password: null,
        google_id: "another-google-subject",
        verified: true
    }]);
    await assert.rejects(
        resolveGoogleAccount(pool, getGoogleIdentity(googleProfile())),
        (error) => error.code === "GOOGLE_ACCOUNT_CONFLICT"
    );
    assert.equal(pool.users[0].google_id, "another-google-subject");
});

test("concurrent Google provisioning returns the single canonical account", async () => {
    const pool = new MemoryPool();
    const identity = getGoogleIdentity(googleProfile());
    const users = await Promise.all([
        resolveGoogleAccount(pool, identity),
        resolveGoogleAccount(pool, identity)
    ]);
    assert.equal(pool.users.length, 1);
    assert.equal(users[0].id, users[1].id);
});

test("explicit linking preserves the native user id and password", async () => {
    const nativeUser = {
        id: 4,
        username: "Native",
        email: "user@example.com",
        password: "bcrypt-hash",
        google_id: null,
        verified: true
    };
    const pool = new MemoryPool([nativeUser]);
    const linked = await linkGoogleAccount(
        pool,
        nativeUser.id,
        getGoogleIdentity(googleProfile())
    );
    assert.equal(linked.id, nativeUser.id);
    assert.equal(linked.google_id, largeGoogleSubject);
    assert.equal(pool.users[0].password, "bcrypt-hash");
});

test("repeating the same verified link is idempotent without replacing it", async () => {
    const user = {
        id: 4,
        username: "Native",
        email: "user@example.com",
        password: "bcrypt-hash",
        google_id: largeGoogleSubject,
        verified: true
    };
    const linked = await linkGoogleAccount(
        new MemoryPool([user]),
        user.id,
        getGoogleIdentity(googleProfile())
    );
    assert.equal(linked.id, user.id);
    assert.equal(linked.google_id, largeGoogleSubject);
});

test("an existing link cannot be treated as valid when verified emails differ", async () => {
    const user = {
        id: 4,
        username: "Native",
        email: "native@example.com",
        password: "bcrypt-hash",
        google_id: largeGoogleSubject,
        verified: true
    };
    await assert.rejects(
        linkGoogleAccount(
            new MemoryPool([user]),
            user.id,
            getGoogleIdentity(googleProfile())
        ),
        (error) => error.code === "GOOGLE_LINK_CONFLICT"
    );
});

test("a Google identity already owned by another user cannot be linked", async () => {
    const pool = new MemoryPool([
        {
            id: 4,
            username: "Native",
            email: "user@example.com",
            password: "hash",
            google_id: null,
            verified: true
        },
        {
            id: 5,
            username: "Other",
            email: "other@example.com",
            password: null,
            google_id: largeGoogleSubject,
            verified: true
        }
    ]);
    await assert.rejects(
        linkGoogleAccount(pool, 4, getGoogleIdentity(googleProfile())),
        (error) => error.code === "GOOGLE_IDENTITY_IN_USE"
    );
    assert.equal(pool.users[0].google_id, null);
});

test("legacy Google identity continuity uses provider subject, not email", async () => {
    const pool = new MemoryPool([], [{
        google_id: largeGoogleSubject,
        displayname: "Legacy Google Name",
        email: "different@example.com"
    }]);
    const user = await resolveGoogleAccount(
        pool,
        getGoogleIdentity(googleProfile({ displayName: "" }))
    );
    assert.equal(user.username, "Legacy Google Name");
    assert.equal(user.email, "user@example.com");
});

test("native registration normalizes email and preserves the verification flow", async () => {
    const pool = new MemoryPool();
    const user = await registerNativeAccount(pool, {
        username: "Native",
        email: " User@Example.com ",
        passwordHash: "bcrypt-hash",
        verificationTokenHash: "hashed-verification-token",
        verificationTokenExpiresAt: new Date("2026-12-30T00:00:00.000Z")
    });
    assert.equal(user.email, "user@example.com");
    assert.equal(user.password, undefined);
    assert.equal(pool.users[0].password, "bcrypt-hash");
    assert.equal(pool.users[0].verify_token, "hashed-verification-token");
    assert.equal(
        pool.users[0].verify_token_expires_at.toISOString(),
        "2026-12-30T00:00:00.000Z"
    );
    await assert.rejects(
        registerNativeAccount(pool, {
            username: "Duplicate",
            email: "user@example.com",
            passwordHash: "another-hash",
            verificationTokenHash: "another-hash",
            verificationTokenExpiresAt: new Date("2026-12-30T00:00:00.000Z")
        }),
        (error) => error instanceof AccountServiceError && error.code === "ACCOUNT_EXISTS"
    );
});

test("verification consumes only a live token and clears it atomically", async () => {
    const token = "a".repeat(64);
    let captured;
    const pool = {
        async query(sql, values) {
            captured = { sql, values };
            return { rows: [{ id: 12 }] };
        }
    };

    assert.equal(await consumeNativeVerificationToken(pool, token), true);
    assert.match(captured.sql, /verify_token_expires_at > CURRENT_TIMESTAMP/);
    assert.match(captured.sql, /SET verified = true, verify_token = NULL, verify_token_expires_at = NULL/);
    assert.deepEqual(captured.values, [
        "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb",
        token
    ]);
});

test("expired or previously consumed verification tokens are rejected", async () => {
    let queryCount = 0;
    const pool = {
        async query(sql) {
            queryCount += 1;
            assert.match(sql, /verify_token_expires_at > CURRENT_TIMESTAMP/);
            return { rows: [] };
        }
    };

    assert.equal(await consumeNativeVerificationToken(pool, "b".repeat(64)), false);
    assert.equal(queryCount, 1);
});

test("verification token can be consumed without the registration session and only once", async () => {
    const token = "c".repeat(64);
    let storedHash = hashVerificationToken(token);
    let expiresAt = Date.now() + 60_000;
    let verified = false;
    const pool = {
        async query(sql, values) {
            assert.match(sql, /verify_token_expires_at > CURRENT_TIMESTAMP/);
            assert.match(sql, /verify_token IN \(\$1, \$2\)/);
            if (!verified && expiresAt > Date.now()
                && [storedHash, token].includes(values[0])
                && [storedHash, token].includes(values[1])) {
                verified = true;
                storedHash = null;
                expiresAt = null;
                return { rows: [{ id: 31 }] };
            }
            return { rows: [] };
        }
    };

    const verifiedOnDeviceB = await consumeNativeVerificationToken(pool, token);
    const reusedOnDeviceA = await consumeNativeVerificationToken(pool, token);

    assert.equal(verifiedOnDeviceB, true);
    assert.equal(reusedOnDeviceA, false);
    assert.equal(verified, true);
});

test("expired verification token cannot be consumed", async () => {
    const token = "d".repeat(64);
    const pool = {
        async query(sql) {
            assert.match(sql, /verify_token_expires_at > CURRENT_TIMESTAMP/);
            return { rows: [] };
        }
    };

    assert.equal(await consumeNativeVerificationToken(pool, token), false);
});

test("verification resend requires matching native credentials and an unverified account", async () => {
    const nativeAccount = {
        id: 32,
        username: "Native",
        email: "native@example.com",
        password: "native-password-hash",
        verified: false
    };
    const requests = [];
    const pool = {
        async query(sql, values) {
            requests.push({ sql, values });
            return { rows: [nativeAccount] };
        }
    };
    const compare = async (password, passwordHash) =>
        password === "correct-password" && passwordHash === "native-password-hash";
    const options = {
        email: " Native@Example.com ",
        password: "correct-password",
        dummyPasswordHash: "dummy-hash",
        compare
    };

    const eligible = await authenticateVerificationResend(pool, options);
    const wrongPassword = await authenticateVerificationResend(pool, {
        ...options,
        password: "wrong-password"
    });

    assert.equal(eligible.id, nativeAccount.id);
    assert.equal(wrongPassword, null);
    assert.equal(requests[0].values[0], "native@example.com");
});

test("verification resend does not authorize Google-only or already verified accounts", async () => {
    const pool = {
        async query() {
            return {
                rows: [{
                    id: 33,
                    password: null,
                    verified: false
                }]
            };
        }
    };
    const options = {
        email: "google@example.com",
        password: "anything",
        dummyPasswordHash: "dummy-hash",
        compare: async (password, hash) => password === "anything" && hash === "dummy-hash"
    };

    assert.equal(await authenticateVerificationResend(pool, options), null);
    pool.query = async () => ({
        rows: [{ id: 34, password: "native-hash", verified: true }]
    });
    assert.equal(await authenticateVerificationResend(pool, options), null);
});

test("resend stores only a digest and limits token rotation to unverified accounts", async () => {
    const token = "e".repeat(64);
    let captured;
    const pool = {
        async query(sql, values) {
            captured = { sql, values };
            return { rows: [{ id: 35 }] };
        }
    };

    assert.equal(
        await rotateNativeVerificationToken(
            pool,
            35,
            token,
            new Date("2026-12-30T00:00:00.000Z")
        ),
        true
    );
    assert.match(captured.sql, /WHERE id = \$3 AND verified = false/);
    assert.equal(captured.values[0], hashVerificationToken(token));
    assert.notEqual(captured.values[0], token);
    assert.equal(captured.values[1].toISOString(), "2026-12-30T00:00:00.000Z");
});

test("failed resend delivery leaves the existing verification token unchanged", async () => {
    const originalTokenHash = hashVerificationToken("original-token");
    const originalExpiry = new Date("2026-12-30T00:00:00.000Z");
    let storedToken = originalTokenHash;
    let storedExpiry = originalExpiry;
    let rotationCount = 0;
    const pool = {
        async query(_sql, values) {
            rotationCount += 1;
            storedToken = values[0];
            storedExpiry = values[1];
            return { rows: [{ id: 36 }] };
        }
    };

    await assert.rejects(
        deliverThenRotateNativeVerificationToken(
            pool,
            36,
            "replacement-token",
            new Date("2026-12-31T00:00:00.000Z"),
            async () => { throw new Error("mock SMTP failure"); }
        ),
        /mock SMTP failure/
    );

    assert.equal(rotationCount, 0);
    assert.equal(storedToken, originalTokenHash);
    assert.equal(storedExpiry, originalExpiry);
});

test("successful resend delivery rotates the token only after mail acceptance", async () => {
    const events = [];
    const token = "f".repeat(64);
    const pool = {
        async query(sql, values) {
            events.push("database-rotation");
            assert.match(sql, /WHERE id = \$3 AND verified = false/);
            assert.equal(values[0], hashVerificationToken(token));
            return { rows: [{ id: 37 }] };
        }
    };

    const rotated = await deliverThenRotateNativeVerificationToken(
        pool,
        37,
        token,
        new Date("2026-12-31T00:00:00.000Z"),
        async () => { events.push("email-accepted"); }
    );

    assert.equal(rotated, true);
    assert.deepEqual(events, ["email-accepted", "database-rotation"]);
});

test("new native account registration creates a pending account without affecting existing users", async () => {
    const pool = new MemoryPool([
        { id: 40, username: "Existing", email: "existing@example.com", password: "existing-hash", google_id: null, verified: true }
    ]);
    const created = await registerNativeAccount(pool, {
        username: "New User",
        email: " NewUser@Example.com ",
        passwordHash: "new-hash",
        verificationTokenHash: hashVerificationToken("new-token"),
        verificationTokenExpiresAt: new Date("2026-12-31T00:00:00.000Z")
    });

    assert.equal(created.email, "newuser@example.com");
    assert.equal(created.verified, false);
    assert.equal(pool.users.length, 2);
    assert.equal(pool.users[0].password, "existing-hash");
    assert.equal(pool.users[0].verified, true);
});

test("existing verified account confirmation requires a matching password without enumeration", async () => {
    const compared = [];
    const pool = {
        async query(_sql, values) {
            assert.deepEqual(values, ["verified@example.com"]);
            return {
                rows: [{ id: 41, password: "verified-hash", verified: true }]
            };
        }
    };
    const compare = async (candidate, storedHash) => {
        compared.push({ candidate, storedHash });
        return candidate === "right-password" && storedHash === "verified-hash";
    };

    assert.equal(
        await resolveExistingAccountForRegistration(pool, {
            email: " Verified@Example.com ",
            password: "right-password",
            dummyPasswordHash: "dummy-hash",
            compare
        }),
        "verified_account_exists"
    );
    assert.equal(
        await resolveExistingAccountForRegistration(pool, {
            email: " Verified@Example.com ",
            password: "wrong-password",
            dummyPasswordHash: "dummy-hash",
            compare
        }),
        null
    );
    assert.deepEqual(compared, [
        { candidate: "right-password", storedHash: "verified-hash" },
        { candidate: "wrong-password", storedHash: "verified-hash" }
    ]);
});

test("existing unverified account returns recovery state only after password confirmation", async () => {
    const pool = {
        async query() {
            return {
                rows: [{ id: 42, password: "pending-hash", verified: false }]
            };
        }
    };
    const compare = async (candidate, storedHash) =>
        candidate === "right-password" && storedHash === "pending-hash";

    assert.equal(
        await resolveExistingAccountForRegistration(pool, {
            email: "pending@example.com",
            password: "right-password",
            dummyPasswordHash: "dummy-hash",
            compare
        }),
        "unverified_account_exists"
    );
    assert.equal(
        await resolveExistingAccountForRegistration(pool, {
            email: "pending@example.com",
            password: "wrong-password",
            dummyPasswordHash: "dummy-hash",
            compare
        }),
        null
    );
});

test("Google-only existing accounts stay generic and preserve constant-time comparison", async () => {
    const compared = [];
    const pool = {
        async query() {
            return {
                rows: [{ id: 43, password: null, verified: true }]
            };
        }
    };
    const compare = async (candidate, storedHash) => {
        compared.push({ candidate, storedHash });
        return true;
    };

    assert.equal(
        await resolveExistingAccountForRegistration(pool, {
            email: "google-only@example.com",
            password: "any-password",
            dummyPasswordHash: "dummy-hash",
            compare
        }),
        null
    );
    assert.deepEqual(compared, [
        { candidate: "any-password", storedHash: "dummy-hash" }
    ]);
});
