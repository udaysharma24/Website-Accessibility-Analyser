import crypto from "node:crypto";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function createCsrfToken(sessionId, secret) {
    if (typeof sessionId !== "string" || !sessionId
        || typeof secret !== "string" || !secret) {
        throw new TypeError("A session ID and session secret are required for CSRF tokens.");
    }
    return crypto.createHmac("sha256", secret)
        .update(`intelliaccess-csrf\0${sessionId}`)
        .digest("base64url");
}

function tokensMatch(supplied, expected) {
    if (typeof supplied !== "string" || supplied.length !== expected.length) {
        return false;
    }
    const suppliedBuffer = Buffer.from(supplied);
    const expectedBuffer = Buffer.from(expected);
    return suppliedBuffer.length === expectedBuffer.length
        && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}

export function createCsrfProtection({ allowedOrigins, sessionSecret }) {
    if (!(allowedOrigins instanceof Set) || !sessionSecret) {
        throw new TypeError("CSRF protection requires the allowed origins and session secret.");
    }

    return (req, res, next) => {
        if (SAFE_METHODS.has(req.method)) {
            return next();
        }

        const origin = req.get("Origin");
        if (!origin || !allowedOrigins.has(origin)) {
            return res.status(403).json({
                code: "ORIGIN_REJECTED",
                message: "This request origin is not allowed."
            });
        }

        if (req.session?.csrfReady !== true || typeof req.sessionID !== "string") {
            return res.status(403).json({
                code: "CSRF_TOKEN_REQUIRED",
                message: "Refresh the page and try again."
            });
        }

        const expected = createCsrfToken(req.sessionID, sessionSecret);
        const supplied = req.get("X-CSRF-Token") || req.body?.csrfToken;
        if (!tokensMatch(supplied, expected)) {
            return res.status(403).json({
                code: "CSRF_TOKEN_INVALID",
                message: "Refresh the page and try again."
            });
        }

        return next();
    };
}
