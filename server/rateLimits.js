import crypto from "node:crypto";
import net from "node:net";
import { ipKeyGenerator, MemoryStore, rateLimit } from "express-rate-limit";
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
    urlAbuseIp: { windowMs: 15 * 60 * 1000, max: 60, message: "Too many requests. Please slow down and try again shortly." },
    urlAbuseActor: { windowMs: 15 * 60 * 1000, max: 20, message: "Too many requests. Please slow down and try again shortly." },
    urlIp: { windowMs: 15 * 60 * 1000, max: 20, message: "Too many audit submissions. Try again later." },
    urlActor: { windowMs: 15 * 60 * 1000, max: 5, message: "Too many audit submissions. Try again later." },
    domainRequestIp: { windowMs: 60 * 60 * 1000, max: 15, message: "Too many domain approval requests. Try again later." },
    domainRequestActor: { windowMs: 60 * 60 * 1000, max: 10, message: "Too many domain approval requests. Try again later." },
    scanAbuseIp: { windowMs: 60 * 60 * 1000, max: 30, message: "Too many scan requests. Please slow down and try again shortly." },
    scanAbuseActor: { windowMs: 60 * 60 * 1000, max: 10, message: "Too many scan requests. Please slow down and try again shortly." },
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
    urlAbuseIp: "URL_ABUSE_IP",
    urlAbuseActor: "URL_ABUSE_ACTOR",
    urlIp: "URL_IP",
    urlActor: "URL_ACTOR",
    domainRequestIp: "DOMAIN_REQUEST_IP",
    domainRequestActor: "DOMAIN_REQUEST_ACTOR",
    scanAbuseIp: "SCAN_ABUSE_IP",
    scanAbuseActor: "SCAN_ABUSE_ACTOR",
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

function makeLimiter(name, policy, keyGenerator, env, familyWindow, store = undefined) {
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
        ...(store ? { store } : {}),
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

function resolveTrustedClientIp(req, env) {
    const configuredSecret = typeof env?.INTERNAL_PROXY_SECRET === "string"
        ? env.INTERNAL_PROXY_SECRET.trim()
        : "";
    if (configuredSecret) {
        const suppliedSecret = req.get("X-IntelliAccess-Proxy-Secret");
        if (typeof suppliedSecret === "string") {
            const expectedBuf = Buffer.from(configuredSecret);
            const suppliedBuf = Buffer.from(suppliedSecret);
            if (expectedBuf.length === suppliedBuf.length
                && crypto.timingSafeEqual(expectedBuf, suppliedBuf)) {
                const forwardedClientIp = req.get("X-IntelliAccess-Client-IP")?.trim() || "";
                if (net.isIP(forwardedClientIp)) {
                    return forwardedClientIp;
                }
            }
        }
    }
    return req.ip;
}

export async function runLimiters(limiters, req, res) {
    const queue = Array.isArray(limiters) ? limiters : [limiters];
    for (const limiter of queue) {
        const allowed = await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (value, error) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (error) {
                    reject(error);
                } else {
                    resolve(value);
                }
            };
            const onResponseDone = () => {
                cleanup();
                finish(false);
            };
            const cleanup = () => {
                res.off("finish", onResponseDone);
                res.off("close", onResponseDone);
            };
            res.once("finish", onResponseDone);
            res.once("close", onResponseDone);
            Promise.resolve()
                .then(() => limiter(req, res, (error) => {
                    cleanup();
                    if (error) {
                        finish(false, error);
                    } else {
                        finish(!res.headersSent);
                    }
                }))
                .catch((error) => {
                    cleanup();
                    finish(false, error);
                });
        });
        if (!allowed || res.headersSent) {
            return false;
        }
    }
    return true;
}

export function getRateLimitActorKey(req, env = process.env) {
    const userId = req.user?.id ?? req.session?.userId;
    if (userId !== undefined && userId !== null) {
        return `user:${String(userId)}`;
    }
    if (typeof req.sessionID === "string" && req.sessionID) {
        return `guest:${req.sessionID}`;
    }
    return `ip:${ipKeyGenerator(resolveTrustedClientIp(req, env))}`;
}

export function createRateLimiters(env = process.env) {
    const windows = {
        auth: { name: "RATE_LIMIT_AUTH_WINDOW_MS", fallback: 15 * 60 * 1000 },
        registration: { name: "RATE_LIMIT_REGISTRATION_WINDOW_MS", fallback: 60 * 60 * 1000 },
        verification: { name: "RATE_LIMIT_VERIFICATION_WINDOW_MS", fallback: 60 * 60 * 1000 },
        oauth: { name: "RATE_LIMIT_OAUTH_WINDOW_MS", fallback: 15 * 60 * 1000 },
        url: { name: "RATE_LIMIT_URL_WINDOW_MS", fallback: 15 * 60 * 1000 },
        domainRequest: { name: "RATE_LIMIT_DOMAIN_REQUEST_WINDOW_MS", fallback: 60 * 60 * 1000 },
        scan: { name: "RATE_LIMIT_SCAN_WINDOW_MS", fallback: 60 * 60 * 1000 },
        ai: { name: "RATE_LIMIT_AI_WINDOW_MS", fallback: 60 * 60 * 1000 },
        persist: { name: "RATE_LIMIT_PERSIST_WINDOW_MS", fallback: 60 * 60 * 1000 }
    };
    const ipKey = (req) => ipKeyGenerator(resolveTrustedClientIp(req, env));
    const actor = (req) => getRateLimitActorKey(req, env);
    const account = (req) => accountKey(req);

    const create = (name, keyGenerator, family, store = undefined) =>
        makeLimiter(name, POLICIES[name], keyGenerator, env, windows[family], store);

    const scanIpStore = new MemoryStore();
    const scanActorStore = new MemoryStore();
    const refundScanQuota = async (req) => {
        // Only called on confirmed internal infrastructure failures (e.g. Chromium
        // sandbox launch failure). Abuse limiters (scanAbuse) are never refunded.
        const ip = ipKey(req);
        const actorKey = actor(req);
        await Promise.all([
            Promise.resolve().then(() => scanIpStore.decrement(ip)).catch(() => {}),
            Promise.resolve().then(() => scanActorStore.decrement(actorKey)).catch(() => {})
        ]);
    };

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
        urlAbuse: [create("urlAbuseIp", ipKey, "url"), create("urlAbuseActor", actor, "url")],
        urlSubmission: [create("urlIp", ipKey, "url"), create("urlActor", actor, "url")],
        domainRequest: [
            create("domainRequestIp", ipKey, "domainRequest"),
            create("domainRequestActor", actor, "domainRequest")
        ],
        scanAbuse: [create("scanAbuseIp", ipKey, "scan"), create("scanAbuseActor", actor, "scan")],
        scan: [
            create("scanIp", ipKey, "scan", scanIpStore),
            create("scanActor", actor, "scan", scanActorStore)
        ],
        refundScanQuota,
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
    urlAbuse: "60 / 15 minutes per IP and 20 / 15 minutes per user or guest session",
    urlSubmission: "20 / 15 minutes per IP and 5 / 15 minutes per user or guest session (post-validation quota)",
    domainRequest: "15 / hour per IP and 10 / hour per user",
    scanAbuse: "30 / hour per IP and 10 / hour per user or guest session",
    puppeteerScan: "10 / hour per IP and 3 / hour per user or guest session (post-authorization quota)",
    aiRecommendations: "10 / hour per IP and 3 / hour per user or guest session",
    resultPersistence: "20 / hour per IP and 10 / hour per user or guest session",
    accountReauthentication: "10 / 15 minutes per IP and 5 / 15 minutes per user"
});
