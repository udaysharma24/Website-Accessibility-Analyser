import crypto from "crypto";

export function normalizeEmail(email) {
    if (typeof email !== "string") {
        return null;
    }

    const normalizedEmail = email.trim().toLowerCase();
    return normalizedEmail || null;
}

export function hashVerificationToken(token) {
    if (typeof token !== "string" || !token) {
        throw new TypeError("A verification token is required.");
    }
    return crypto.createHash("sha256").update(token).digest("hex");
}

export async function verifyPasswordHash(password, passwordHash, compare) {
    if (typeof passwordHash !== "string" || !passwordHash || typeof password !== "string") {
        return false;
    }
    return compare(password, passwordHash);
}

export function issueOAuthState(req, intent, userId = null) {
    const token = crypto.randomBytes(32).toString("hex");
    req.session.oauthFlow = {
        intent,
        userId: userId === null ? null : String(userId),
        reauthenticatedAt: intent === "link" ? req.session.linkReauthAt : null,
        stateHash: crypto.createHash("sha256").update(token).digest("hex"),
        createdAt: Date.now()
    };
    if (intent === "link") {
        delete req.session.linkReauthAt;
    } else {
        delete req.session.linkReauthAt;
        delete req.session.linkIntentTokenHash;
    }
    return token;
}

export function consumeOAuthState(req, state, now = Date.now()) {
    const flow = req.session?.oauthFlow;
    delete req.session.oauthFlow;

    if (typeof state !== "string" || !flow
        || !["login", "link"].includes(flow.intent)
        || !Number.isFinite(flow.createdAt)
        || now - flow.createdAt < 0
        || now - flow.createdAt > 10 * 60 * 1000) {
        return null;
    }

    const suppliedHash = crypto.createHash("sha256").update(state).digest();
    const expectedHash = Buffer.from(flow.stateHash || "", "hex");
    if (expectedHash.length !== suppliedHash.length
        || !crypto.timingSafeEqual(expectedHash, suppliedHash)) {
        return null;
    }

    return flow;
}
