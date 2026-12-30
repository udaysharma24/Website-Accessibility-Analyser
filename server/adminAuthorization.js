import { getSessionIdentity } from "./auditAuthorization.js";

export async function authorizeSuperAdmin(pool, req) {
    const identity = getSessionIdentity(req);
    if (identity.kind !== "authenticated") {
        return {
            allowed: false,
            status: 401,
            code: "AUTHENTICATION_REQUIRED",
            message: "Sign in with a verified administrator account to continue."
        };
    }

    const result = await pool.query(
        "SELECT role, verified FROM users WHERE id = $1 LIMIT 1",
        [identity.userId]
    );
    const user = result.rows[0];
    if (!user || user.verified !== true || user.role !== "super_admin") {
        return {
            allowed: false,
            status: 403,
            code: "ADMIN_ACCESS_REQUIRED",
            message: "Super Admin access is required."
        };
    }

    return { allowed: true, userId: identity.userId };
}
