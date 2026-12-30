import {
    hashVerificationToken,
    normalizeEmail,
    verifyPasswordHash
} from "./authUtils.js";

export class AccountServiceError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.name = "AccountServiceError";
        this.code = code;
        this.status = status;
    }
}

export async function resolveExistingAccountForRegistration(
    pool,
    { email, password, dummyPasswordHash, compare }
) {
    const normalizedEmail = normalizeEmail(email);
    const result = normalizedEmail
        ? await pool.query(
            `SELECT id, password, verified
             FROM users
             WHERE lower(btrim(email)) = $1
             ORDER BY id
             LIMIT 2`,
            [normalizedEmail]
        )
        : { rows: [] };
    const user = result.rows.length === 1 ? result.rows[0] : null;
    const candidatePassword = typeof password === "string" ? password : "";
    const passwordMatches = await verifyPasswordHash(
        candidatePassword,
        user?.password || dummyPasswordHash,
        compare
    );

    if (!user || typeof user.password !== "string" || !user.password || !passwordMatches) {
        return null;
    }
    return user.verified === true
        ? "verified_account_exists"
        : "unverified_account_exists";
}

export async function authenticateVerificationResend(
    pool,
    { email, password, dummyPasswordHash, compare }
) {
    const normalizedEmail = normalizeEmail(email);
    const result = normalizedEmail
        ? await pool.query(
            `SELECT id, username, email, password, verified
             FROM users
             WHERE lower(btrim(email)) = $1
             ORDER BY id
             LIMIT 2`,
            [normalizedEmail]
        )
        : { rows: [] };
    const user = result.rows.length === 1 ? result.rows[0] : null;
    const candidatePassword = typeof password === "string" ? password : "";
    const passwordMatches = await verifyPasswordHash(
        candidatePassword,
        user?.password || dummyPasswordHash,
        compare
    );

    return user
        && typeof user.password === "string"
        && user.password
        && user.verified === false
        && passwordMatches
        ? user
        : null;
}

export async function consumeNativeVerificationToken(pool, token) {
    const result = await pool.query(
        `UPDATE users
         SET verified = true, verify_token = NULL, verify_token_expires_at = NULL
         WHERE verified = false
           AND verify_token_expires_at > CURRENT_TIMESTAMP
           AND verify_token IN ($1, $2)
         RETURNING id`,
        [hashVerificationToken(token), token]
    );
    return result.rows.length === 1;
}

export async function rotateNativeVerificationToken(pool, userId, token, expiresAt) {
    const result = await pool.query(
        `UPDATE users
         SET verify_token = $1, verify_token_expires_at = $2
         WHERE id = $3 AND verified = false
         RETURNING id`,
        [hashVerificationToken(token), expiresAt, userId]
    );
    return result.rows.length === 1;
}

export async function deliverThenRotateNativeVerificationToken(
    pool,
    userId,
    token,
    expiresAt,
    deliver
) {
    if (typeof deliver !== "function") {
        throw new TypeError("A verification email delivery function is required.");
    }
    await deliver();
    return rotateNativeVerificationToken(pool, userId, token, expiresAt);
}

export async function registerNativeAccount(
    pool,
    { username, email, passwordHash, verificationTokenHash, verificationTokenExpiresAt }
) {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail || typeof passwordHash !== "string" || !passwordHash) {
        throw new AccountServiceError(
            "INVALID_NATIVE_ACCOUNT",
            "Please don't leave the fields empty.",
            400
        );
    }
    const existing = await pool.query(
        "SELECT id FROM users WHERE lower(btrim(email)) = $1 LIMIT 1",
        [normalizedEmail]
    );
    if (existing.rows.length) {
        throw new AccountServiceError(
            "ACCOUNT_EXISTS",
            "This User already exists",
            409
        );
    }

    try {
        const result = await pool.query(
            `INSERT INTO users (
                 username, email, password, verified, verify_token, verify_token_expires_at
             )
             VALUES ($1, $2, $3, false, $4, $5)
             RETURNING id, username, email, verified`,
            [
                username,
                normalizedEmail,
                passwordHash,
                verificationTokenHash,
                verificationTokenExpiresAt
            ]
        );
        return result.rows[0];
    } catch (error) {
        if (error.code === "23505") {
            throw new AccountServiceError(
                "ACCOUNT_EXISTS",
                "This User already exists",
                409
            );
        }
        if (error.code === "23502") {
            throw new AccountServiceError(
                "INVALID_NATIVE_ACCOUNT",
                "Please don't leave the fields empty.",
                400
            );
        }
        throw error;
    }
}

export function getGoogleIdentity(profile) {
    const subject = typeof profile?.sub === "string"
        ? profile.sub
        : typeof profile?.id === "string"
            ? profile.id
            : null;
    const emailEntry = Array.isArray(profile?.emails)
        ? profile.emails.find((entry) => entry?.type === "account") || profile.emails[0]
        : null;
    const email = normalizeEmail(profile?.email || emailEntry?.value);
    const emailVerified = profile?.email_verified === true
        || profile?.verified === true
        || emailEntry?.verified === true;

    if (!subject) {
        throw new AccountServiceError(
            "GOOGLE_PROFILE_INVALID",
            "Google did not provide a valid account subject.",
            401
        );
    }
    return {
        subject,
        email,
        emailVerified,
        displayName: typeof profile?.displayName === "string" ? profile.displayName.trim() : ""
    };
}

function requireVerifiedEmail(identity) {
    if (!identity.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identity.email)) {
        throw new AccountServiceError(
            "GOOGLE_PROFILE_INVALID",
            "Google did not provide a valid email address.",
            401
        );
    }
    if (identity.emailVerified !== true) {
        throw new AccountServiceError(
            "GOOGLE_EMAIL_UNVERIFIED",
            "Google must confirm ownership of the email address before sign-in.",
            403
        );
    }
}

async function findByGoogleId(pool, subject) {
    const result = await pool.query(
        "SELECT id, username, email, google_id, verified FROM users WHERE google_id = $1 LIMIT 1",
        [subject]
    );
    return result.rows[0] || null;
}

async function findByEmail(pool, email) {
    const result = await pool.query(
        `SELECT id, username, email, google_id, verified,
                (password IS NOT NULL) AS has_password
         FROM users
         WHERE lower(btrim(email)) = $1
         ORDER BY id
         LIMIT 2`,
        [email]
    );
    return result.rows;
}

function emailConflictError(accounts) {
    if (accounts.some((account) => account.has_password === true)) {
        return new AccountServiceError(
            "GOOGLE_LINK_REQUIRED",
            "This email already has a password account. Sign in with that account and explicitly link Google.",
            409
        );
    }
    return new AccountServiceError(
        "GOOGLE_ACCOUNT_CONFLICT",
        "An account already uses this email with a different Google identity.",
        409
    );
}

export async function resolveGoogleAccount(pool, identity) {
    if (typeof identity?.subject !== "string" || !identity.subject) {
        throw new AccountServiceError(
            "GOOGLE_PROFILE_INVALID",
            "Google did not provide a valid account subject.",
            401
        );
    }
    const existingGoogleAccount = await findByGoogleId(pool, identity.subject);
    if (existingGoogleAccount) {
        if (existingGoogleAccount.verified !== true) {
            throw new AccountServiceError(
                "GOOGLE_ACCOUNT_UNVERIFIED",
                "This account must be verified before Google sign-in.",
                403
            );
        }
        return existingGoogleAccount;
    }

    requireVerifiedEmail(identity);
    identity.email = normalizeEmail(identity.email);
    const legacy = await pool.query(
        "SELECT displayname FROM googleusers WHERE google_id = $1 LIMIT 1",
        [identity.subject]
    );
    const emailAccounts = await findByEmail(pool, identity.email);
    if (emailAccounts.length) {
        throw emailConflictError(emailAccounts);
    }

    const username = identity.displayName
        || (typeof legacy.rows[0]?.displayname === "string" && legacy.rows[0].displayname.trim())
        || identity.email.split("@")[0]
        || "Google user";

    try {
        const inserted = await pool.query(
            `INSERT INTO users (username, email, password, google_id, verified, verify_token)
             VALUES ($1, $2, NULL, $3, true, NULL)
             RETURNING id, username, email, google_id, verified`,
            [username, identity.email, identity.subject]
        );
        return inserted.rows[0];
    } catch (error) {
        if (error.code !== "23505") {
            throw error;
        }

        const accountCreatedByConcurrentRequest = await findByGoogleId(pool, identity.subject);
        if (accountCreatedByConcurrentRequest) {
            return accountCreatedByConcurrentRequest;
        }

        const emailConflict = await findByEmail(pool, identity.email);
        if (emailConflict.length) {
            throw emailConflictError(emailConflict);
        }

        throw new AccountServiceError(
            "GOOGLE_ACCOUNT_CONFLICT",
            "The Google account could not be linked safely. Please try again.",
            409
        );
    }
}

export async function linkGoogleAccount(pool, userId, identity) {
    if (typeof identity?.subject !== "string" || !identity.subject) {
        throw new AccountServiceError(
            "GOOGLE_PROFILE_INVALID",
            "Google did not provide a valid account subject.",
            401
        );
    }
    requireVerifiedEmail(identity);
    identity.email = normalizeEmail(identity.email);

    let result;
    try {
        result = await pool.query(
            `UPDATE users
             SET google_id = $1
             WHERE id = $2
               AND google_id IS NULL
               AND password IS NOT NULL
               AND verified = true
               AND lower(btrim(email)) = $3
             RETURNING id, username, email, google_id, verified`,
            [identity.subject, userId, identity.email]
        );
    } catch (error) {
        if (error.code !== "23505") {
            throw error;
        }
    }
    if (result?.rows?.[0]) {
        return result.rows[0];
    }

    const current = await pool.query(
        "SELECT id, google_id, email FROM users WHERE id = $1 LIMIT 1",
        [userId]
    );
    const linkedOwner = await findByGoogleId(pool, identity.subject);
    if (linkedOwner && String(linkedOwner.id) !== String(userId)) {
        throw new AccountServiceError(
            "GOOGLE_IDENTITY_IN_USE",
            "This Google account is already linked to another account.",
            409
        );
    }
    if (current.rows[0]?.google_id === identity.subject
        && normalizeEmail(current.rows[0]?.email) === identity.email) {
        return linkedOwner || current.rows[0];
    }
    throw new AccountServiceError(
        "GOOGLE_LINK_CONFLICT",
        "The Google account email must match your verified account, and an existing link cannot be replaced.",
        409
    );
}
