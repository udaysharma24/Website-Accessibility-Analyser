import crypto from "node:crypto";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { normalizeEmail } from "./authUtils.js";

const POLICIES = {
    csrf: { windowMs: 15 * 60 * 1000, max: 60, message: "Too many security-token requests." },
    loginIp: { windowMs: 15 * 60 * 1000, max: 15, message: "Too many sign-in attempts. Try again later." },
    loginAccount: { windowMs: 15 * 60 * 1000, max: 5, message: "Too many sign-in attempts. Try again later." },
    registrationIp: { windowMs: 60 * 60 * 1000, max: 5, message: "Too many registration attempts. Try again later." },
    registrationAccount: { windowMs: 60 * 60 * 1000, max: 3, message: "Too many registration attempts. Try again later." },
    verificationIp: { windowMs: 60 * 60 * 1000, max: 3, message: "Too many verification requests. Try again later." },
    verificationAccount: { windowMs: 60 * 60 * 1000, max: 3, message: "Too many verification requests. Try again later." },
    verificationToken: { windowMs: 60 * 60 * 1000, max: 5, message: "Too many verification attempts. Try again later." },
    oauthIp: { windowMs: 15 * 60 * 1000, max: 10, message: "Too many Google sign-in attempts. Try again later." },
    urlIp: { windowMs: 15 * 60 * 1000, max: 10, message: "Too many audit submissions. Try again later." },
    urlActor: { windowMs: 15 * 60 * 1000, max: 5, message: "Too many audit submissions. Try again later." },
    scanIp: { windowMs: 60 * 60 * 1000, max: 10, message: "Too many scans. Try again later." },
    scanActor: { windowMs: 60 * 60 * 1000, max: 3, message: "Too many scans. Try again later." },
    aiIp: { windowMs: 60 * 60 * 1000, max: 10, message: "Too many recommendation requests. Try again later." },
    aiActor: { windowMs: 60 * 60 * 1000, max: 3, message: "Too many recommendation requests. Try again later." },
    persistIp: { windowMs: 60 * 60 * 1000, max: 20, message: "Too many result-save requests. Try again later." },
    persistActor: { windowMs: 60 * 60 * 1000, max: 10, message: "Too many result-save requests. Try again later." },
    reauthIp: { windowMs: 15 * 60 * 1000, max: 10, message: "Too many password verification attempts. Try again later." },
    reauthActor: { windowMs: 15 * 60 * 1000, max: 5, message: "Too many password verification attempts. Try again later." }
};

const ENV_NAMES = {
    csrf: "CSRF",
    loginIp: "LOGIN_IP",
    loginAccount: "LOGIN_ACCOUNT",
    registrationIp: "REGISTRATION_IP",
    registrationAccount: "REGISTRATION_ACCOUNT",
    verificationIp: "VERIFICATION_IP",
    verificationAccount: "VERIFICATION_ACCOUNT",
    verificationToken: "VERIFICATION_TOKEN",
    oauthIp: "OAUTH_IP",
    urlIp: "URL_IP",
    urlActor: "URL_ACTOR",
    scanIp: "SCAN_IP",
    scanActor: "SCAN_ACTOR",
    aiIp: "AI_IP",
    aiActor: "AI_ACTOR",
    persistIp: "PERSIST_IP",
    persistActor: "PERSIST_ACTOR",
    reauthIp: "REAUTH_IP",
    reauthActor: "REAUTH_ACTOR"
};

function readPositiveInteger(env, name, fallback, maximum) {
    const rawValue = env[name];
    if (rawValue === undefined || rawValue === "") {
        return fallback;
    }
    const value = Number(rawValue);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
        throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
    }
    return value;
}

function accountKey(req) {
    const email = normalizeEmail(req.body?.email);
    const identifier = email || "invalid-account";
    return `account:${crypto.createHash("sha256").update(identifier).digest("hex")}`;
}

function verificationTokenKey(req) {
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    return `verification:${crypto.createHash("sha256").update(token).digest("hex")}`;
}

function makeLimiter(name, policy, keyGenerator, env, familyWindow) {
    const suffix = ENV_NAMES[name];
    const windowMs = readPositiveInteger(
        env,
        familyWindow.name,
        familyWindow.fallback,
        7 * 24 * 60 * 60 * 1000
    );
    const limit = readPositiveInteger(env, `RATE_LIMIT_${suffix}_MAX`, policy.max, 100000);

    return rateLimit({
        windowMs,
        limit,
        keyGenerator,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        handler(req, res) {
            const resetTime = req.rateLimit?.resetTime;
            const retryAfterSeconds = resetTime instanceof Date
                ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
                : Math.ceil(windowMs / 1000);
            res.set("Retry-After", String(retryAfterSeconds));
            return res.status(429).json({
                code: "RATE_LIMITED",
                message: policy.message,
                retryAfterSeconds
            });
        }
    });
}

export function createRateLimiters(env = process.env) {
    const windows = {
        auth: { name: "RATE_LIMIT_AUTH_WINDOW_MS", fallback: 15 * 60 * 1000 },
        registration: { name: "RATE_LIMIT_REGISTRATION_WINDOW_MS", fallback: 60 * 60 * 1000 },
        verification: { name: "RATE_LIMIT_VERIFICATION_WINDOW_MS", fallback: 60 * 60 * 1000 },
        oauth: { name: "RATE_LIMIT_OAUTH_WINDOW_MS", fallback: 15 * 60 * 1000 },
        url: { name: "RATE_LIMIT_URL_WINDOW_MS", fallback: 15 * 60 * 1000 },
        scan: { name: "RATE_LIMIT_SCAN_WINDOW_MS", fallback: 60 * 60 * 1000 },
        ai: { name: "RATE_LIMIT_AI_WINDOW_MS", fallback: 60 * 60 * 1000 },
        persist: { name: "RATE_LIMIT_PERSIST_WINDOW_MS", fallback: 60 * 60 * 1000 }
    };
    const ipKey = (req) => ipKeyGenerator(req.ip);
    const actor = (req) => {
        const userId = req.user?.id ?? req.session?.userId;
        if (userId !== undefined && userId !== null) {
            return `user:${String(userId)}`;
        }
        if (typeof req.sessionID === "string" && req.sessionID) {
            return `guest:${req.sessionID}`;
        }
        return `ip:${ipKeyGenerator(req.ip)}`;
    };
    const account = (req) => accountKey(req);

    const create = (name, keyGenerator, family) =>
        makeLimiter(name, POLICIES[name], keyGenerator, env, windows[family]);

    return {
        csrf: create("csrf", ipKey, "auth"),
        login: [create("loginIp", ipKey, "auth"), create("loginAccount", account, "auth")],
        registration: [
            create("registrationIp", ipKey, "registration"),
            create("registrationAccount", account, "registration")
        ],
        verification: [
            create("verificationIp", ipKey, "verification"),
            create("verificationAccount", account, "verification")
        ],
        verificationToken: [
            create("verificationIp", ipKey, "verification"),
            create("verificationToken", verificationTokenKey, "verification")
        ],
        oauth: create("oauthIp", ipKey, "oauth"),
        urlSubmission: [create("urlIp", ipKey, "url"), create("urlActor", actor, "url")],
        scan: [create("scanIp", ipKey, "scan"), create("scanActor", actor, "scan")],
        ai: [create("aiIp", ipKey, "ai"), create("aiActor", actor, "ai")],
        persist: [create("persistIp", ipKey, "persist"), create("persistActor", actor, "persist")],
        reauthentication: [
            create("reauthIp", ipKey, "auth"),
            create("reauthActor", actor, "auth")
        ]
    };
}

export const RATE_LIMIT_DEFAULTS = Object.freeze({
    csrf: "60 / 15 minutes per IP",
    login: "15 / 15 minutes per IP and 5 / 15 minutes per normalized account",
    registration: "5 / hour per IP and 3 / hour per normalized account",
    verificationEmail: "3 / hour per IP and normalized account",
    googleOAuth: "10 / 15 minutes per IP",
    urlSubmission: "10 / 15 minutes per IP and 5 / 15 minutes per user or guest session",
    puppeteerScan: "10 / hour per IP and 3 / hour per user or guest session",
    aiRecommendations: "10 / hour per IP and 3 / hour per user or guest session",
    resultPersistence: "20 / hour per IP and 10 / hour per user or guest session",
    accountReauthentication: "10 / 15 minutes per IP and 5 / 15 minutes per user"
});
