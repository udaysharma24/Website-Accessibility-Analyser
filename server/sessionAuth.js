const AUTH_AND_AUDIT_SESSION_KEYS = [
    "passport",
    "userId",
    "userid",
    "authenticated",
    "authMethod",
    "username",
    "linkReauthAt",
    "linkIntentTokenHash",
    "oauthFlow",
    "url",
    "audit_id",
    "guestAuditIds",
    "csrfReady"
];

const VALID_SAMESITE_VALUES = new Set(["lax", "strict", "none"]);

export function resolveCookieSameSite(env = process.env) {
    const raw = typeof env?.SESSION_COOKIE_SAMESITE === "string"
        ? env.SESSION_COOKIE_SAMESITE.trim().toLowerCase()
        : "";
    if (!raw) {
        return "lax";
    }
    if (!VALID_SAMESITE_VALUES.has(raw)) {
        throw new Error("SESSION_COOKIE_SAMESITE must be 'lax', 'strict', or 'none'.");
    }
    return raw;
}

export function getSessionCookieOptions(isProduction, env = process.env) {
    return {
        maxAge: 1000 * 60 * 60 * 24, // 1 day
        path: "/",
        httpOnly: true,              // prevent JS access
        secure: isProduction,
        sameSite: resolveCookieSameSite(env)
    };
}

export function getSessionCookieClearOptions(isProduction, env = process.env) {
    return {
        path: "/",
        httpOnly: true,
        secure: isProduction,
        sameSite: resolveCookieSameSite(env)
    };
}

export function hasAuthenticatedOrLegacySession(req) {
    const session = req?.session;
    return Boolean(
        req?.user
        || session?.userId
        || session?.userid
        || session?.authenticated === true
        || (session?.authMethod && session.authMethod !== "guest")
        || session?.passport?.user
        || session?.username
    );
}

function passportLogout(req) {
    return new Promise((resolve, reject) => {
        if (typeof req.logout !== "function") {
            req.user = undefined;
            return resolve();
        }
        req.logout({ keepSessionInfo: true }, (error) => {
            if (error) {
                return reject(error);
            }
            req.user = undefined;
            return resolve();
        });
    });
}

function regenerateSession(req) {
    return new Promise((resolve, reject) => {
        req.session.regenerate((error) => error ? reject(error) : resolve());
    });
}

function saveSession(req) {
    return new Promise((resolve, reject) => {
        req.session.save((error) => error ? reject(error) : resolve());
    });
}

export async function destroySession(req) {
    await passportLogout(req);
    if (!req.session) {
        return;
    }
    if (req.session.passport) {
        delete req.session.passport;
    }
    await new Promise((resolve, reject) => {
        req.session.destroy((error) => error ? reject(error) : resolve());
    });
}

export async function transitionToGuestSession(req) {
    if (!hasAuthenticatedOrLegacySession(req)) {
        return { transitioned: false };
    }
    await passportLogout(req);
    if (!req.session) {
        return { transitioned: true };
    }
    await regenerateSession(req);
    for (const key of AUTH_AND_AUDIT_SESSION_KEYS) {
        delete req.session[key];
    }
    req.session.guestMode = true;
    await saveSession(req);
    return { transitioned: true };
}

export function establishLoginSession(req, user, authMethod) {
    return new Promise((resolve, reject) => {
        req.logIn(user, { session: true }, (error) => {
            if (error) {
                return reject(error);
            }
            req.session.userId = String(user.id);
            req.session.authenticated = true;
            req.session.authMethod = authMethod;
            req.session.username = user.username;
            delete req.session.userid;
            delete req.session.audit_id;
            delete req.session.url;
            delete req.session.guestMode;
            delete req.session.guestAuditIds;
            req.session.save((saveError) => {
                if (saveError) {
                    return reject(saveError);
                }
                return resolve();
            });
        });
    });
}
