export function getSessionIdentity(req) {
    const session = req.session || {};
    const rawUserId = session.userId;

    if (rawUserId === undefined || rawUserId === null) {
        const staleAuthentication = session.userid !== undefined
            || session.authenticated === true
            || session.passport?.user !== undefined
            || req.user !== undefined;
        return staleAuthentication
            ? { kind: "invalid" }
            : { kind: "guest" };
    }

    const userId = String(rawUserId);
    if (!/^[1-9]\d*$/.test(userId)
        || session.authenticated !== true
        || !["password", "google"].includes(session.authMethod)
        || !req.user
        || String(req.user.id) !== userId) {
        return { kind: "invalid" };
    }

    return { kind: "authenticated", userId, user: req.user };
}

export function getAuditOwnerId(identity) {
    if (identity.kind === "authenticated") {
        return identity.user.id;
    }
    if (identity.kind === "guest") {
        return null;
    }
    throw new Error("Cannot create an audit for an invalid session.");
}

export async function authorizeAudit(pool, req, auditId) {
    const identity = getSessionIdentity(req);
    if (identity.kind === "invalid") {
        return {
            allowed: false,
            status: 401,
            code: "AUTHENTICATION_REQUIRED",
            message: "Your session is no longer valid. Sign in again."
        };
    }

    if (typeof auditId !== "string" && typeof auditId !== "number") {
        return {
            allowed: false,
            status: 404,
            code: "AUDIT_NOT_FOUND",
            message: "The requested audit is unavailable."
        };
    }
    const normalizedAuditId = String(auditId);
    if (!/^[1-9]\d*$/.test(normalizedAuditId)) {
        return {
            allowed: false,
            status: 404,
            code: "AUDIT_NOT_FOUND",
            message: "The requested audit is unavailable."
        };
    }

    const result = await pool.query(
        "SELECT id, user_id, url FROM audit_history WHERE id = $1 LIMIT 1",
        [normalizedAuditId]
    );
    const audit = result.rows[0];
    if (!audit) {
        return {
            allowed: false,
            status: 404,
            code: "AUDIT_NOT_FOUND",
            message: "The requested audit is unavailable."
        };
    }

    if (identity.kind === "authenticated") {
        if (audit.user_id !== null && audit.user_id !== undefined
            && String(audit.user_id) === identity.userId) {
            return { allowed: true, audit, identity };
        }
    } else {
        const guestAuditIds = Array.isArray(req.session?.guestAuditIds)
            ? req.session.guestAuditIds.map(String)
            : [];
        if ((audit.user_id === null || audit.user_id === undefined)
            && guestAuditIds.includes(String(audit.id))) {
            return { allowed: true, audit, identity };
        }
    }

    return {
        allowed: false,
        status: 404,
        code: "AUDIT_NOT_FOUND",
        message: "The requested audit is unavailable."
    };
}
